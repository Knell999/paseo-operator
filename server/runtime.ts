import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { ActionView, BatchView, FeedMessage, OperatorEvent, OperatorStatus } from "../shared/events";
import { operatorFeed } from "../shared/events";
import {
  acknowledgeBatchesRpc,
  acknowledgeEnvironmentRpc,
  acknowledgeFeedLossRpc,
  acknowledgeStateResetRpc,
  briefNowRpc,
  ensureOperatorRpc,
  resolveActionRpc,
} from "../shared/rpc";
import { DEFAULT_OPERATOR_MODEL, operatorSettings, type OperatorSettingsValues } from "../shared/settings";
import { ActionManager } from "./actions";
import { Dispatcher } from "./dispatcher";
import { EnvironmentGuard } from "./environment";
import { FeedStore, type NewEvent } from "./feed";
import { FeedLedger } from "./feed-ledger";
import { listAllAgents } from "./fleet";
import { isOperatorMetadata, registerHooks } from "./hooks";
import { errorMessage, OperatorMcpServer } from "./mcp-server";
import {
  OPERATOR_MCP_SERVER,
  OperatorAgent,
  operatorAllowedTools,
  optionsMismatch,
} from "./operator-agent";
import { StateStore, toBatchView } from "./state";
import { createTools, TOOL_NAMES } from "./tools";
import { readTurn } from "./turn-summary";

const SNAPSHOT_EVENTS = 300;
const SWEEP_INTERVAL_MS = 30_000;
const OPEN_FINGERPRINT_TIMEOUT_MS = 15_000;
const ENV_CHECK_TIMEOUT_MS = 15_000;
const REATTACH_RETRY_MS = 60_000;
const OBSERVE_RETRY_MS = 30_000;

type Push = (message: FeedMessage) => Promise<void>;

const DEFAULT_SETTINGS: OperatorSettingsValues = {
  enabled: true,
  model: DEFAULT_OPERATOR_MODEL,
  urgentImmediate: true,
  completionBatchMinutes: 5,
  periodicMinutes: 30,
};

export class OperatorRuntime {
  private paseoApi: PaseoApi | null = null;
  private settingsValues: OperatorSettingsValues = DEFAULT_SETTINGS;
  private readonly subscribers = new Set<Push>();
  private operatorRuntime: OperatorStatus["operator"]["runtime"] = "unknown";
  /** Counts turn starts and ends of the operator, to order them against snapshot reads. */
  private runtimeMark = 0;
  /** Counts opens of the operator session; a reattach snapshot read before an open is stale. */
  private sessionOpenMark = 0;
  private operatorTurn: string | null = null;
  private backgroundCount = 0;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly cleanups: (() => void | Promise<void>)[] = [];
  /** Problems of the plugin itself, shown on the screen. */
  private readonly problems = new Map<string, string>();

  private mcpFailed: string | null = null;
  /** The current daemon event observation; one at a time. */
  private observation: { live(): boolean; stop(): void } | null = null;
  private observeRetry: ReturnType<typeof setTimeout> | null = null;
  /** After a failed reattachment, the next try waits until this time. */
  private reattachRetryAt = 0;
  private sweeping: Promise<void> = Promise.resolve();
  private sweepRunning = false;
  private stopping = false;

  readonly store: StateStore;
  readonly ledger: FeedLedger;
  readonly feed: FeedStore;
  readonly env: EnvironmentGuard;
  readonly operator: OperatorAgent;
  readonly actions: ActionManager;
  readonly mcp: OperatorMcpServer;
  readonly dispatcher: Dispatcher;
  private readonly mcpReady: Promise<void>;

  constructor(private readonly server: PluginServerContext) {
    const log = (message: string) => console.log(`[operator] ${message}`);
    this.log = log;
    this.store = new StateStore(log);
    const state = this.store.get();
    // The ledger settles the seq reservation and the losses the files show before any event.
    this.ledger = new FeedLedger(this.store, log, () => this.emitStatus());
    this.feed = new FeedStore(
      log,
      () => this.emitStatus(),
      (loss) => this.ledger.onLoss(loss),
      () => this.ledger.onIssued(),
    );
    this.ledger.start(this.feed);
    // Every appended event, the "보고 생략" marker included, reaches connected screens.
    this.feed.onEvent((event) => this.broadcast({ type: "event", event }));
    // After a lost record, every event already in the feed has an unknown report status.
    // An unreadable feed gives no boundary: it stays pending (no event is recorded meanwhile)
    // and is set on the first start that can read the feed.
    if ((state.corruptBackup || state.unknownBoundaryPending) && state.unknownThroughSeq === null && !this.store.readOnly()) {
      const readable = !this.feed.unreadable();
      const boundary = this.feed.maxSeq();
      void this.store
        .mutate((draft) => {
          if (draft.unknownThroughSeq !== null) return;
          if (!readable) {
            draft.unknownBoundaryPending = true;
            return;
          }
          draft.unknownThroughSeq = boundary;
          draft.unknownBoundaryPending = false;
          if (!draft.pauseReasons.some((reason) => reason.code === "state_corrupt")) {
            draft.reportedThroughSeq = Math.max(draft.reportedThroughSeq, boundary);
          }
        })
        .catch((error) => log(`recording the unknown boundary failed: ${errorMessage(error)}`));
    }
    this.env = new EnvironmentGuard(
      this.store,
      () => this.paseoApi,
      log,
      () => this.emitStatus(),
      // A check that ended after its caller gave up: only a confirmed result wakes the next
      // step. A failure waits for a change event or the next timer, so it cannot loop.
      (outcome) => {
        if (outcome === "confirmed") this.dispatcher?.wake("environment");
      },
    );
    this.operator = new OperatorAgent(
      this.store,
      () => this.paseoApi,
      () => this.settingsValues.model,
      TOOL_NAMES,
      log,
      (id) => {
        this.mcp.revoke(id);
        void this.actions
          .expireForOperator(id)
          .catch((error) => this.log(`expiring proposals failed: ${errorMessage(error)}`));
      },
      () => {
        this.emitStatus();
        this.dispatcher?.wake("operator");
      },
    );
    this.actions = new ActionManager({
      store: this.store,
      paseo: () => this.paseoApi,
      log,
      isPaused: () => this.env.isPaused(),
      activeOperatorId: () => this.operator.activeId(),
      checkEnvironment: async () => (await this.env.check(ENV_CHECK_TIMEOUT_MS)) === "confirmed",
      isEnvironmentConfirmed: () => this.env.isConfirmedNow(),
      checkOperatorOptions: () => this.checkOperatorOptions(),
      isOperatorId: (id) => this.operator.isOperatorId(id),
      isRetiredOperator: (id) => this.store.get().retiredIds.includes(id),
      emitAction: (view) => this.broadcast({ type: "action", action: view }),
      markEventDirective: (seq, actionId) => this.markEventDirective(seq, actionId),
    });
    const tools = createTools({
      paseo: () => this.paseoApi,
      feed: this.feed,
      actions: this.actions,
      isOperatorId: (id) => this.operator.isOperatorId(id),
    });
    this.mcp = new OperatorMcpServer({
      tools: TOOL_NAMES.map((name) => tools[name]),
      log,
      authorizeCall: async (operatorId, tool) => {
        const operator = this.store.get().operator;
        if (!operator || operator.id !== operatorId) return "이 토큰의 오퍼레이터는 더 이상 쓰이지 않습니다.";
        if (operator.status !== "active") return `오퍼레이터 상태가 ${operator.status}라 도구를 쓸 수 없습니다.`;
        if (this.env.isPaused()) {
          return `일시 중지 중입니다: ${this.env.reasons().map((r) => r.detail).join(", ")}`;
        }
        if (tool.kind === "propose") {
          if (!this.env.isConfirmedNow()) return "환경 지문을 확인하는 중이라 제안할 수 없습니다. 잠시 후 다시 시도하세요.";
          return this.checkOperatorOptions();
        }
        return null;
      },
    });
    this.mcpReady = this.mcp.start().then(
      () => log(`operator MCP server at ${this.mcp.url}`),
      (error) => {
        // Without the dedicated server nothing is attached; the screen shows why.
        this.mcpFailed = errorMessage(error);
        this.problems.set("mcp", `전용 MCP 서버를 시작하지 못했습니다: ${this.mcpFailed}`);
        log(`operator MCP server failed: ${this.mcpFailed}`);
        this.emitStatus();
      },
    );
    this.dispatcher = new Dispatcher({
      store: this.store,
      feed: this.feed,
      env: this.env,
      operator: this.operator,
      paseo: () => this.paseoApi,
      settings: () => this.settingsValues,
      needsReattach: () => this.reattachNeeded(),
      operatorBusy: () => this.operatorRuntime === "running" || this.operatorRuntime === "initializing",
      checkOperatorOptions: (options) => this.compareOptions(options),
      reattach: () => (this.reattachDue() ? this.reattach() : Promise.resolve()),
      runtimeMark: () => this.runtimeMark,
      setOperatorRuntime: (status, mark) => this.observeSnapshotRuntime(status, mark),
      noteProblem: (key, message) => this.noteProblem(key, message),
      feedReady: () => this.ledger.ready(),
      emitStatus: () => this.emitStatus(),
      emitBatches: () => this.broadcast({ type: "batch", batches: this.batchViews() }),
      log,
    });
  }

  private readonly log: (message: string) => void;

  async start(): Promise<void> {
    const settings = this.server.registerSettings(operatorSettings);
    const applySettings = (state: Awaited<ReturnType<typeof settings.read>>) => {
      if (state.status === "ready") this.settingsValues = state.values;
      this.dispatcher.wake("settings");
    };
    // The first read must not overwrite a newer value the subscription delivered while it ran.
    let updatesSeen = 0;
    this.cleanups.push(
      settings.subscribe((state) => {
        updatesSeen += 1;
        applySettings(state);
      }),
    );
    void settings
      .read()
      .then((state) => {
        if (updatesSeen === 0) applySettings(state);
      })
      .catch((error) => this.log(`settings read failed: ${errorMessage(error)}`));

    registerHooks(this.server, {
      keepPaseo: (paseo) => this.keepPaseo(paseo),
      isOperator: (agent) => this.isOperator(agent),
      record: (event) => this.record(event),
      onOperatorTurnStarted: (agentId, turnId) => {
        if (agentId !== this.operator.currentId()) return;
        this.runtimeMark += 1;
        this.operatorTurn = turnId;
        this.setRuntime("running");
      },
      onOperatorTurnEnded: (agentId, turnId, outcome) => this.onOperatorTurnEnded(agentId, turnId, outcome),
      onOperatorArchived: (agentId) => this.operator.retire(agentId, null),
      linkTurn: (agentId, ids) => this.actions.linkTurn(agentId, ids),
      holdCreateLinks: (ids, agentId, seq) => this.actions.holdCreateLinks(ids, agentId, seq),
      openOperatorSession: (request) => this.openOperatorSession(request),
    });

    this.server.handle(operatorFeed, (_input, { paseo, push, signal }) => {
      this.keepPaseo(paseo);
      const subscriber: Push = (message) => push(message);
      this.subscribers.add(subscriber);
      signal.addEventListener("abort", () => this.subscribers.delete(subscriber), { once: true });
      void push(this.snapshot()).catch(() => undefined);
      // An app connection is a wake-up: recovered reports can go out now.
      this.dispatcher.wake("app-connected");
    });

    this.server.handle(ensureOperatorRpc, async (_input, { paseo }) => {
      this.keepPaseo(paseo);
      let error: string | null = this.corruptRefusal();
      if (!error) {
        try {
          await this.operator.ensure();
        } catch (caught) {
          error = errorMessage(caught);
        }
      }
      this.dispatcher.wake("ensure");
      const operator = this.store.get().operator;
      return {
        operatorId: operator && operator.status !== "retired" ? operator.id : null,
        status: (operator?.status ?? "none") as "none" | "creating" | "active" | "retired",
        error,
      };
    });

    this.server.handle(briefNowRpc, async (_input, { paseo }) => {
      this.keepPaseo(paseo);
      const corrupt = this.corruptRefusal();
      if (corrupt) return { queued: false, reason: corrupt };
      if (!this.operator.activeId()) return { queued: false, reason: "오퍼레이터가 없습니다." };
      await this.dispatcher.requestManualBrief();
      return { queued: true, reason: this.dispatcher.manualWaitReason() };
    });

    this.server.handle(resolveActionRpc, async ({ actionId, decision }, { paseo }) => {
      this.keepPaseo(paseo);
      const corrupt = this.corruptRefusal();
      if (corrupt) return { status: this.actions.get(actionId)?.status ?? "failed", message: corrupt };
      return this.actions.resolve(actionId, decision);
    });

    this.server.handle(acknowledgeEnvironmentRpc, async (_input, { paseo }) => {
      this.keepPaseo(paseo);
      const corrupt = this.corruptRefusal();
      if (corrupt) return { resumed: false, message: corrupt };
      return this.acknowledgeEnvironment();
    });

    this.server.handle(acknowledgeBatchesRpc, async ({ messageIds, droppedVersion }, { paseo }) => {
      this.keepPaseo(paseo);
      const corrupt = this.corruptRefusal();
      if (corrupt) throw new Error(corrupt);
      return { cleared: await this.dispatcher.acknowledgeBatches(messageIds, droppedVersion) };
    });

    this.server.handle(acknowledgeFeedLossRpc, async ({ version }, { paseo }) => {
      this.keepPaseo(paseo);
      // Only the losses the user saw: an entry added after the screen showed `version` stays.
      return this.ledger.acknowledge(version);
    });

    this.server.handle(acknowledgeStateResetRpc, async (_input, { paseo }) => {
      this.keepPaseo(paseo);
      return this.acknowledgeStateReset();
    });

    await this.actions.recoverOnStart();
    const sweep = setInterval(() => this.runSweep(), SWEEP_INTERVAL_MS);
    this.cleanups.push(() => clearInterval(sweep));
    // Before any change event, a fresh start cannot have read the fingerprint yet.
    void this.env.recompute();
  }

  /** Stops timers and waits for a dispatch step, the sweep, the fingerprint check, and writes. */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.dispatcher.stop();
    if (this.statusTimer) clearTimeout(this.statusTimer);
    for (const cleanup of this.cleanups.splice(0)) await cleanup();
    await this.sweeping;
    await this.env.idle();
    await this.feed.idle();
    await this.store.idle();
    await this.mcp.close();
  }

  /** "새 기록으로 시작": clears `state_corrupt` after an unreadable state.json was moved aside. */
  async acknowledgeStateReset(): Promise<{ cleared: boolean; message: string }> {
    const readOnly = this.store.readOnly();
    if (readOnly) {
      return { cleared: false, message: `기록을 쓸 수 없어 초기화할 수 없습니다. 파일 권한을 확인한 뒤 플러그인을 다시 시작해 주세요. (${readOnly})` };
    }
    if (!this.store.get().pauseReasons.some((reason) => reason.code === "state_corrupt")) {
      return { cleared: false, message: "초기화할 손상 기록이 없습니다." };
    }
    const feedMax = this.feed.maxSeq();
    const feedReadable = !this.feed.unreadable();
    await this.store.mutate((draft) => {
      draft.pauseReasons = draft.pauseReasons.filter((reason) => reason.code !== "state_corrupt");
      draft.corruptBackup = null;
      // Events that existed before the loss are not reported again. Without a readable feed the
      // boundary is not known yet: it stays pending instead of being fixed at 0.
      if (draft.unknownThroughSeq === null && !feedReadable) {
        draft.unknownBoundaryPending = true;
        return;
      }
      const boundary = draft.unknownThroughSeq ?? feedMax;
      draft.unknownThroughSeq = boundary;
      draft.reportedThroughSeq = Math.max(draft.reportedThroughSeq, boundary);
    });
    this.emitStatus();
    void this.env.recompute().then(() => this.dispatcher.wake("state-reset"));
    return {
      cleared: true,
      message: "새 기록으로 시작합니다. 이전 오퍼레이터가 있었다면 직접 보관해 주세요. 격리 재확인이 필요합니다.",
    };
  }

  /**
   * A late link: the event shows the directive. If it is still waiting to be reported it moves to
   * the urgent delay; if it is already in an outbox or reported, only the display changes.
   */
  private markEventDirective(seq: number, actionId: string): void {
    this.feed.updateEvent(seq, (event) => {
      // Decided when the change is applied, against the record at that moment.
      const state = this.store.get();
      const reported = seq <= Math.max(state.reportedThroughSeq, state.unknownThroughSeq ?? 0);
      const outbox = state.outbox;
      const inFlight = outbox?.fromSeq != null && outbox.toSeq != null && seq >= outbox.fromSeq && seq <= outbox.toSeq;
      queueMicrotask(() => this.dispatcher.wake("directive-linked"));
      return {
        ...event,
        directiveActionIds: event.directiveActionIds.includes(actionId)
          ? event.directiveActionIds
          : [...event.directiveActionIds, actionId],
        digest: !reported && !inFlight && event.digest !== "none" ? "urgent" : event.digest,
      };
    });
  }

  /** Changes wait until the user confirms starting over after a lost record. */
  private corruptRefusal(): string | null {
    if (!this.store.get().pauseReasons.some((reason) => reason.code === "state_corrupt")) return null;
    return this.store.readOnly()
      ? "기록 파일을 쓸 수 없어 아무것도 바꾸지 않습니다. 파일 권한을 확인한 뒤 플러그인을 다시 시작해 주세요."
      : "기록이 손상되어 멈춰 있습니다. 관제 화면에서 \"새 기록으로 시작\"을 먼저 눌러 주세요.";
  }

  /** A problem of the plugin itself (start failure, MCP server), shown in the status. */
  noteProblem(key: string, message: string | null): void {
    if (message === null) this.problems.delete(key);
    else this.problems.set(key, message);
    this.emitStatus();
  }

  /** One sweep at a time, the first one included; a call that finds one running is skipped. */
  private runSweep(): void {
    if (this.sweepRunning || this.stopping) return;
    // A feed record whose save failed is tried again here (the ledger spaces retries by 30 s).
    this.ledger.flush();
    // An unreadable fingerprint as the only pause reason is read again here (spaced by the guard).
    this.env.retryUnreadable();
    this.sweepRunning = true;
    this.sweeping = this.actions
      .sweep()
      .catch((error) => this.log(`sweep failed: ${errorMessage(error)}`))
      .then(() => this.refreshBackgroundCount())
      .finally(() => {
        this.sweepRunning = false;
      });
  }

  /** The first `paseo` a handler receives is kept for the worker's lifetime. */
  keepPaseo(paseo: PaseoApi): void {
    if (this.paseoApi) return;
    this.paseoApi = paseo;
    this.log("Paseo connection available");
    this.cleanups.push(() => {
      if (this.observeRetry) clearTimeout(this.observeRetry);
      this.observeRetry = null;
      this.observation?.stop();
    });
    this.observeDaemon(paseo);
    void this.env.recompute().then(() => this.dispatcher.wake("paseo"));
    void this.operator.recover().catch((error) => this.log(`operator recovery: ${errorMessage(error)}`));
    // The sweep refreshes the background count too; one listing at a time.
    this.runSweep();
  }

  /**
   * Catalog and config events drive the pause. The installed SDK (`client/dist/connection/
   * owned.js`) calls `snapshot` again after a disconnect or a buffer overflow, with no `error`;
   * events in that gap are lost. So every snapshot after the first of a subscription is a gap and
   * pauses like a catalog change. `error` ends the subscription (the SDK releases it); that also
   * pauses, and a new subscription opens after a delay. Until a subscription is live again,
   * "격리 재확인" is refused.
   */
  private observeDaemon(paseo: PaseoApi): void {
    if (this.stopping) return;
    this.observation?.stop();
    const observation = paseo.observeEvents([
      "status.server_info",
      "status.daemon_config_changed",
      "status.plugin_catalog_changed",
    ]);
    let snapshots = 0;
    let ended = false;
    const unsubscribe = observation.subscribe({
      snapshot: () => {
        if (ended) return;
        snapshots += 1;
        if (snapshots > 1) {
          const message = "데몬 변경 감시가 다시 연결되었습니다. 끊긴 동안의 변경은 알 수 없습니다.";
          this.log(message);
          void this.env.noteObservationLost("변경 감시가 끊겼다가 다시 연결됨").catch(() => undefined);
        }
        this.noteProblem("observe", null);
      },
      update: (message) => {
        if (ended || message.type !== "status") return;
        const payload = message.payload as { status?: string; version?: string; pluginId?: string };
        if (payload.status === "server_info") this.env.noteServerInfo(payload.version ?? null);
        else if (payload.status === "daemon_config_changed") this.env.noteDaemonConfigChanged();
        else if (payload.status === "plugin_catalog_changed" && payload.pluginId) {
          void this.env.noteCatalogChanged(payload.pluginId);
        }
      },
      error: (error) => {
        if (ended) return;
        ended = true;
        const message = `데몬 변경 감시가 끊겼습니다: ${errorMessage(error)}`;
        this.log(message);
        this.noteProblem("observe", message);
        void this.env.noteObservationLost("변경 감시가 끊긴 동안의 변경을 알 수 없음").catch(() => undefined);
        unsubscribe();
        void observation.release().catch(() => undefined);
        if (this.observeRetry) clearTimeout(this.observeRetry);
        this.observeRetry = setTimeout(() => {
          this.observeRetry = null;
          this.observeDaemon(paseo);
        }, OBSERVE_RETRY_MS);
      },
    });
    this.observation = {
      // Live: a snapshot arrived, no error since, and the SDK holds a subscription ID (it clears
      // the ID on a disconnect until the next snapshot).
      live: () => !ended && snapshots > 0 && observation.subscriptionId !== null,
      stop: () => {
        if (ended) return;
        ended = true;
        unsubscribe();
        void observation.release().catch(() => undefined);
      },
    };
  }

  /** "격리 재확인": refused while the change observation is not live. */
  async acknowledgeEnvironment(): Promise<{ resumed: boolean; message: string }> {
    if (!this.observation?.live()) {
      return {
        resumed: false,
        message: "데몬 변경 감시가 아직 준비되지 않아 재확인할 수 없습니다. 감시가 다시 연결된 뒤에 눌러 주세요.",
      };
    }
    const result = await this.env.acknowledge();
    // After the await: the observation may have dropped while the fingerprint was computed.
    if (result.ok && !this.observation?.live()) {
      void this.env.noteObservationLost("재확인하는 동안 변경 감시가 끊김").catch(() => undefined);
      return { resumed: false, message: "재확인하는 동안 변경 감시가 끊겼습니다. 다시 연결된 뒤에 눌러 주세요." };
    }
    this.dispatcher.wake("acknowledged");
    return { resumed: result.ok && !this.env.isPaused(), message: result.message };
  }

  private isOperator(agent: Pick<PluginHookAgent, "id" | "metadata">): boolean {
    return this.operator.isOperatorId(agent.id) || isOperatorMetadata(agent);
  }

  private record(input: NewEvent): OperatorEvent | null {
    const event = this.feed.append(input);
    this.emitStatus();
    if (!event) return null;
    this.feed.requestTrim(
      (e) => {
        const state = this.store.get();
        return e.digest !== "none" && e.seq > Math.max(state.reportedThroughSeq, state.unknownThroughSeq ?? 0);
      },
      // The events of the current outbox: a rejected send puts them back in line.
      (e) => {
        const outbox = this.store.get().outbox;
        // An outbox that covers no seq protects nothing.
        return (
          outbox?.fromSeq != null && outbox.toSeq != null && e.digest !== "none" && e.seq >= outbox.fromSeq && e.seq <= outbox.toSeq
        );
      },
    );
    this.dispatcher.wake("event");
    return event;
  }

  private async onOperatorTurnEnded(
    agentId: string,
    turnId: string | null,
    outcome: "completed" | "failed" | "canceled",
  ): Promise<void> {
    if (agentId === this.operator.currentId()) {
      this.runtimeMark += 1;
      // A late end of an earlier turn does not end the one that started after it, and an end
      // without a turn ID cannot show which turn ended while one is known to run. The sweep's
      // snapshot (taken after this mark) settles the status then.
      if (this.operatorTurn === null || (turnId !== null && turnId === this.operatorTurn)) {
        this.operatorTurn = null;
        this.setRuntime("idle");
      }
    }
    const paseo = this.paseoApi;
    if (paseo) {
      const summary = await readTurn(paseo, agentId, turnId);
      if (summary.read) await this.dispatcher.recordOperatorTurn(summary.inputMessageIds, outcome);
    }
    this.dispatcher.wake("operator-turn");
  }

  /**
   * Attaches the dedicated MCP server to an interactive open of the operator (`creating` or
   * `active`) only when a fresh environment check is `confirmed` and still stands. A timeout, an
   * error, an unreadable item, a pause, or a failed MCP server attaches nothing and leaves the
   * session waiting for reattachment. History opens get nothing: Paseo clears their MCP servers.
   */
  private async openOperatorSession(request: PluginSessionOpenRequest): Promise<PluginSessionOpenRequest | undefined> {
    const operator = this.store.get().operator;
    if (!operator || operator.id !== request.agentId || operator.status === "retired") return undefined;
    if (request.purpose !== "interactive") return undefined;
    // A reattach decision taken from a snapshot before this open no longer holds.
    this.sessionOpenMark += 1;
    await this.mcpReady;
    const outcome = await this.env.check(OPEN_FINGERPRINT_TIMEOUT_MS);
    const refusal = this.mcpFailed
      ? `MCP 서버 실패 (${this.mcpFailed})`
      : outcome !== "confirmed" || !this.env.isConfirmedNow()
        ? `환경 확인 결과 ${outcome}${this.env.isPaused() ? ", 일시 중지" : ""}`
        : null;
    if (refusal) {
      await this.setAwaitingReattach(operator.id).catch(() => undefined);
      this.log(`operator open (${request.reason}) not attached: ${refusal}`);
      this.emitStatus();
      return undefined;
    }
    try {
      await this.setAwaitingReattach(null);
    } catch (error) {
      this.log(`operator open (${request.reason}) not attached: state write failed (${errorMessage(error)})`);
      return undefined;
    }
    // After the last await: the same operator, still confirmed, no pause, server still up.
    const current = this.store.get().operator;
    if (
      current?.id !== operator.id ||
      current.status === "retired" ||
      !this.env.isConfirmedNow() ||
      this.mcpFailed ||
      !this.mcp.running
    ) {
      void this.setAwaitingReattach(current?.id === operator.id ? operator.id : null).catch(() => undefined);
      this.log(`operator open (${request.reason}) not attached: conditions changed during the open`);
      this.emitStatus();
      return undefined;
    }
    this.log(`operator open (${request.reason}): dedicated tools attached`);
    this.emitStatus();
    return {
      ...request,
      mcpServers: {
        ...request.mcpServers,
        [OPERATOR_MCP_SERVER]: {
          type: "http",
          url: this.mcp.url,
          headers: { Authorization: `Bearer ${this.mcp.tokenFor(operator.id)}` },
          alwaysLoad: true,
        },
      },
    };
  }

  /**
   * After a pause ends, a session opened during the pause lacks the dedicated server. Reopen it
   * while idle; `reload()` interrupts a running turn and has no idle-only option.
   */
  private async reattach(): Promise<void> {
    const paseo = this.paseoApi;
    const operatorId = this.operator.activeId();
    if (!paseo || !operatorId || this.env.isPaused() || this.mcpFailed) return;
    if ((await this.env.check(ENV_CHECK_TIMEOUT_MS)) !== "confirmed") return;
    const mark = this.runtimeMark;
    const openMark = this.sessionOpenMark;
    const snapshot = await paseo.agents.ref(operatorId).refresh().catch(() => undefined);
    if (!snapshot) return;
    const agent = snapshot.agent;
    this.observeSnapshotRuntime(agent.status, mark);
    // A turn started or ended, or the session was opened, while the snapshot was read: it may
    // describe the session before that, so no decision is taken from it. The turn end or the
    // open wakes the dispatcher, which comes back here with a fresh snapshot.
    const snapshotStale = () => this.runtimeMark !== mark || this.sessionOpenMark !== openMark;
    if (snapshotStale()) return;
    if (agent.status === "closed") {
      // No live session: the next open runs the hook and attaches.
      await this.setAwaitingReattach(null);
      this.emitStatus();
      return;
    }
    if (agent.status !== "idle" || agent.activeTurn) return;
    // After the last await: still the active operator, still confirmed, and nothing seen since
    // the snapshot says a turn runs (`reload()` would interrupt it).
    if (this.operator.activeId() !== operatorId || !this.env.isConfirmedNow()) return;
    if (snapshotStale() || this.operatorTurn !== null || this.operatorRuntime === "running" || this.operatorRuntime === "initializing") return;
    this.log("reopening operator session to attach dedicated tools");
    try {
      await paseo.agents.ref(operatorId).reload();
    } catch (error) {
      const message = `오퍼레이터 세션을 다시 열지 못했습니다: ${errorMessage(error)}`;
      this.log(message);
      this.noteProblem("reattach", message);
      this.reattachRetryAt = Date.now() + REATTACH_RETRY_MS;
      return;
    }
    this.emitStatus();
    // Only a cleared flag (the open attached the tools) moves on at once.
    if (!this.reattachNeeded()) {
      this.noteProblem("reattach", null);
      this.reattachRetryAt = 0;
      this.dispatcher.wake("reattached");
    } else {
      this.reattachRetryAt = Date.now() + REATTACH_RETRY_MS;
    }
  }

  /** The dispatcher calls `reattach` only when this returns true. */
  private reattachDue(): boolean {
    return Date.now() >= this.reattachRetryAt;
  }

  /**
   * Stored in state.json: a session opened without the dedicated server stays without it until
   * reopened, also across a reload of this plugin.
   */
  private reattachNeeded(): boolean {
    const pending = this.store.get().awaitingReattachFor;
    return pending !== null && pending === this.operator.activeId();
  }

  private async setAwaitingReattach(operatorId: string | null): Promise<void> {
    if (this.store.get().awaitingReattachFor === operatorId) return;
    await this.store.mutate((draft) => {
      draft.awaitingReattachFor = operatorId;
    });
  }

  /** Before each dispatch, proposal, and execution. A mismatch pauses until a new operator. */
  async checkOperatorOptions(): Promise<string | null> {
    const paseo = this.paseoApi;
    const operatorId = this.operator.activeId();
    if (!paseo || !operatorId) return "오퍼레이터가 없습니다.";
    const snapshot = await paseo.agents.ref(operatorId).refresh().catch(() => undefined);
    if (!snapshot) return "오퍼레이터 상태를 확인하지 못했습니다.";
    return this.compareOptions(snapshot.agent.options);
  }

  private async compareOptions(options: unknown): Promise<string | null> {
    const mismatch = optionsMismatch(options, operatorAllowedTools(TOOL_NAMES));
    if (!mismatch) return null;
    await this.env.addReason("options_mismatch", mismatch);
    return `오퍼레이터 옵션이 기대값과 다릅니다(${mismatch}). 오퍼레이터를 보관하고 새로 시작해야 합니다.`;
  }

  /** A status read by a snapshot applies only if no turn start or end was seen since `mark`. */
  private observeSnapshotRuntime(status: string, mark: number): void {
    if (mark !== this.runtimeMark) return;
    // Read after every turn start and end seen so far: a session not running has no turn, also
    // when the end of the known turn arrived without its ID.
    if (status !== "running" && status !== "initializing") this.operatorTurn = null;
    this.setRuntime(status);
  }

  private setRuntime(status: string): void {
    const known = ["idle", "running", "closed", "error", "initializing"] as const;
    const next = (known as readonly string[]).includes(status) ? (status as (typeof known)[number]) : "unknown";
    if (next === this.operatorRuntime) return;
    this.operatorRuntime = next;
    this.emitStatus();
  }

  private async refreshBackgroundCount(): Promise<void> {
    const paseo = this.paseoApi;
    if (!paseo) return;
    try {
      const mark = this.runtimeMark;
      const agents = (await listAllAgents(paseo, true)).items;
      const count = agents.filter((a) => a.background).length;
      if (count !== this.backgroundCount) {
        this.backgroundCount = count;
        this.emitStatus();
      }
      const operatorId = this.operator.currentId();
      const operator = operatorId ? agents.find((a) => a.id === operatorId) : undefined;
      if (operator) this.observeSnapshotRuntime(operator.status, mark);
    } catch {
      // Best effort.
    }
  }

  statusView(): OperatorStatus {
    const state = this.store.get();
    const operator = state.operator;
    const pending = this.dispatcher.pendingEvents(state).length;
    return {
      operator: {
        id: operator?.id ?? null,
        status: operator?.status ?? "none",
        note: operator?.note ?? null,
        lastError: operator?.status === "creating" ? operator.lastError : null,
        runtime: operator && operator.status !== "retired" ? this.operatorRuntime : "unknown",
      },
      pauseReasons: [...state.pauseReasons],
      awaitingReattach: this.reattachNeeded(),
      recoveryWaiting: this.paseoApi === null && (pending > 0 || state.outbox !== null),
      lastDispatchAt: state.lastDispatchAt,
      reportedThroughSeq: state.reportedThroughSeq,
      hasOutbox: state.outbox !== null,
      inFlightThroughSeq: state.outbox?.toSeq ?? null,
      pendingReportCount: pending,
      droppedUnresolved: { ...state.droppedUnresolved },
      fingerprintAcknowledgedAt: state.acknowledgedFingerprint?.at ?? null,
      backgroundAgentCount: this.backgroundCount,
      stateReadOnly: this.store.readOnly() !== null,
      unknownThroughSeq: state.unknownThroughSeq,
      feedLoss: this.ledger.view(),
      problems: [
        ...this.problems.values(),
        ...(this.env.lastFailure() ? [this.env.lastFailure()!] : []),
        ...(this.feed.writeError() ? [`피드 기록 실패: ${this.feed.writeError()}`] : []),
        ...this.ledger.problems(),
      ],
    };
  }

  private batchViews(): BatchView[] {
    return this.store.get().batches.map(toBatchView);
  }

  private snapshot(): FeedMessage {
    return {
      type: "snapshot",
      events: this.feed.recent(SNAPSHOT_EVENTS) as OperatorEvent[],
      actions: this.actions.views() as ActionView[],
      batches: this.batchViews(),
      status: this.statusView(),
    };
  }

  private broadcast(message: FeedMessage): void {
    for (const push of this.subscribers) void push(message).catch(() => undefined);
  }

  /** Coalesced: hooks and timers can change the status many times in a burst. */
  emitStatus(): void {
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.broadcast({ type: "status", status: this.statusView() });
    }, 150);
  }
}
