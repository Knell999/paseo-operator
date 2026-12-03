import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { OperatorEvent } from "../shared/events";
import type { OperatorSettingsValues } from "../shared/settings";
import { fitDigest, permissionKey } from "./digest";
import type { EnvironmentGuard } from "./environment";
import type { FeedStore } from "./feed";
import { isOperatorAgent, listAllAgents } from "./fleet";
import { errorMessage } from "./mcp-server";
import { classifyRequestError, type OperatorAgent } from "./operator-agent";
import { batchIsUnresolved, type BatchRecord, type OutboxRecord, type PersistedState, type StateStore } from "./state";

export const URGENT_DELAY_MS = 20_000;
export const RETRY_INTERVAL_MS = 30_000;
export const MAX_SEND_ATTEMPTS = 3;
const FALLBACK_INTERVAL_MS = 60_000;
const REJECT_BACKOFF_MS = 60_000;
const ENV_CHECK_TIMEOUT_MS = 15_000;
const MAX_UNRESOLVED_BATCHES = 200;
const MAX_RESOLVED_BATCHES = 50;

export interface DispatcherDeps {
  store: StateStore;
  feed: FeedStore;
  env: EnvironmentGuard;
  operator: OperatorAgent;
  paseo(): PaseoApi | null;
  settings(): OperatorSettingsValues;
  needsReattach(): boolean;
  /** Synchronous: the operator's last known runtime state says a turn is running. */
  operatorBusy(): boolean;
  /** Refreshes the operator and compares its options. Returns a refusal reason or null. */
  checkOperatorOptions(snapshotOptions: unknown): Promise<string | null>;
  /** Reopens an idle operator session so the dedicated server is attached again. */
  reattach(): Promise<void>;
  /** A mark taken before a snapshot read; the snapshot applies only if nothing newer was seen. */
  runtimeMark(): number;
  setOperatorRuntime(status: string, mark: number): void;
  /** Shows or clears a problem of the plugin itself on the screen. */
  noteProblem(key: string, message: string | null): void;
  /**
   * The feed finished its start (losses compared, a lost record classified, seqs reserved). Until
   * then the events in memory may include ones already reported under a lost record: no new digest.
   */
  feedReady(): boolean;
  emitStatus(): void;
  emitBatches(): void;
  log(message: string): void;
}

/**
 * Sends digests to the operator, one at a time, through a single outbox:
 * prepared → accepted | rejected | unknown | conflict. Nothing is ever sent again automatically
 * once it ends; `reportedThroughSeq` only covers a contiguous range.
 */
export class Dispatcher {
  private busy = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly fallback: ReturnType<typeof setInterval>;
  private rejectedUntil = 0;
  private readonly knownResolved = new Set<string>();
  private stopped = false;
  private inFlight: Promise<void> = Promise.resolve();

  constructor(private readonly deps: DispatcherDeps) {
    this.fallback = setInterval(() => this.wake("interval"), FALLBACK_INTERVAL_MS);
  }

  /** Stops scheduling and waits for a step in progress to end. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.fallback);
    if (this.timer) clearTimeout(this.timer);
    await this.inFlight;
  }

  /** Operator turn end, ensure, settings, manual briefing, resume after pause, app connect. */
  wake(_reason: string): void {
    if (this.stopped) return;
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    this.inFlight = this.step()
      .catch((error) => this.deps.log(`dispatch step failed: ${errorMessage(error)}`))
      .finally(() => {
        this.busy = false;
        this.deps.emitStatus();
        if (this.again) {
          this.again = false;
          this.wake("again");
        }
      });
  }

  private scheduleAt(time: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    // A time that is not a number would make `setTimeout` fire at once, again and again.
    const wanted = time - Date.now();
    const delay = Number.isFinite(wanted) ? Math.max(250, Math.min(wanted, FALLBACK_INTERVAL_MS)) : FALLBACK_INTERVAL_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.wake("timer");
    }, delay);
  }

  /** Reportable events not yet covered by `reportedThroughSeq` or the outbox. */
  pendingEvents(state: Readonly<PersistedState> = this.deps.store.get()): OperatorEvent[] {
    const floor = Math.max(state.reportedThroughSeq, state.outbox?.toSeq ?? 0, state.unknownThroughSeq ?? 0);
    return this.deps.feed.all().filter((event) => event.seq > floor && event.digest !== "none");
  }

  resolvedPermissions(): Set<string> {
    const resolved = new Set(this.knownResolved);
    for (const event of this.deps.feed.all()) {
      if (event.kind === "permission_resolved" && event.permission) {
        resolved.add(permissionKey(event.agentId, event.permission.requestId));
      }
    }
    return resolved;
  }

  private isUrgent(event: OperatorEvent, resolved: ReadonlySet<string>): boolean {
    if (event.digest !== "urgent") return false;
    if (event.kind === "permission_requested" && event.permission) {
      return !resolved.has(permissionKey(event.agentId, event.permission.requestId));
    }
    return true;
  }

  /** When the queued events become eligible, or null when nothing is queued. */
  private eventsDueAt(events: OperatorEvent[]): number | null {
    if (events.length === 0) return null;
    const settings = this.deps.settings();
    const resolved = this.resolvedPermissions();
    let due = Date.parse(events[0].at) + settings.completionBatchMinutes * 60_000;
    if (settings.urgentImmediate) {
      for (const event of events) {
        if (this.isUrgent(event, resolved)) due = Math.min(due, Date.parse(event.at) + URGENT_DELAY_MS);
      }
    }
    return due;
  }

  private periodicDueAt(state: Readonly<PersistedState>): number | null {
    if (!state.lastPeriodicAt) return null;
    return Date.parse(state.lastPeriodicAt) + this.deps.settings().periodicMinutes * 60_000;
  }

  private async step(): Promise<void> {
    // Reattachment does not wait for a send to be due: an idle operator gets its tools back now.
    if (this.deps.needsReattach() && !this.deps.env.isPaused()) await this.deps.reattach();
    const state = this.deps.store.get();
    if (state.outbox) {
      await this.continueOutbox(state.outbox);
      return;
    }
    if (!this.deps.feedReady()) return;
    const now = Date.now();
    const operator = state.operator;
    if (!operator || operator.status !== "active") return;
    if (!state.lastPeriodicAt) {
      await this.deps.store.mutate((draft) => {
        draft.lastPeriodicAt ??= new Date().toISOString();
      });
    }
    const eventsDue = this.eventsDueAt(this.pendingEvents());
    const periodicDue = this.periodicDueAt(this.deps.store.get());
    const manual = this.deps.store.get().manualBriefAt !== null;
    const candidates = [eventsDue, periodicDue].filter((t): t is number => t !== null);
    const nextDue = candidates.length > 0 ? Math.min(...candidates) : null;
    if (!manual && (nextDue === null || nextDue > now)) {
      if (nextDue !== null) this.scheduleAt(nextDue);
      return;
    }
    if (!manual && !this.deps.settings().enabled) return;
    if (!manual && now < this.rejectedUntil) {
      this.scheduleAt(this.rejectedUntil);
      return;
    }

    const paseo = this.deps.paseo();
    if (!paseo) return;
    if (!(await this.prepareToSend(paseo, operator.id, manual))) return;

    // The periodic briefing is skipped when nothing happened and no agent is running.
    let kind: BatchRecord["kind"] = "digest";
    let fleet: Awaited<ReturnType<typeof listAllAgents>>["items"] | null = null;
    let fleetTruncated = false;
    let backgroundCount: number | null = null;
    const periodicNow = periodicDue !== null && periodicDue <= now;
    if (manual || periodicNow) {
      const listing = await listAllAgents(paseo, true);
      fleet = listing.items.filter((a) => !a.background && !isOperatorAgent(a) && !this.deps.operator.isOperatorId(a.id));
      fleetTruncated = listing.truncated;
      backgroundCount = listing.items.filter((a) => a.background).length;
      const since = state.lastPeriodicAt ? Date.parse(state.lastPeriodicAt) : 0;
      const anyEvents = this.deps.feed.all().some((e) => e.kind !== "omitted" && Date.parse(e.at) > since);
      const anyRunning = fleet.some((a) => a.status === "running");
      if (manual) kind = "manual";
      else if (anyEvents || anyRunning) kind = "periodic";
      else {
        await this.deps.store.mutate((draft) => {
          draft.lastPeriodicAt = new Date().toISOString();
        });
        fleet = null;
        backgroundCount = null;
        if (eventsDue === null || eventsDue > now) {
          this.wakeLater();
          return;
        }
      }
    }

    // Compare queued permission requests with what is pending now.
    for (const event of this.pendingEvents()) {
      if (event.kind !== "permission_requested" || !event.permission || !event.agentId) continue;
      const key = permissionKey(event.agentId, event.permission.requestId);
      if (this.knownResolved.has(key)) continue;
      const snapshot = await paseo.agents.ref(event.agentId).refresh().catch(() => undefined);
      if (snapshot !== undefined && !snapshot?.agent.pendingPermissions.some((p) => p.id === event.permission!.requestId)) {
        this.knownResolved.add(key);
      }
    }

    // From here to the outbox write there is no await: the events and the range are read together.
    if (!this.deps.feedReady() || !this.stillClear(operator.id, kind === "manual")) return;
    const current = this.deps.store.get();
    const events = this.pendingEvents(current);
    this.pruneKnownResolved(events);
    if (kind === "digest") {
      const due = this.eventsDueAt(events);
      if (due === null || due > Date.now()) {
        if (due !== null) this.scheduleAt(due);
        return;
      }
    }
    const fromSeq = current.reportedThroughSeq + 1;
    const fitted = fitDigest(
      { kind, fromSeq, resolvedPermissions: this.resolvedPermissions(), fleet, fleetTruncated, backgroundCount },
      events,
    );
    // Cut short by size: the range ends at the last included event, the rest stays unreported.
    const cut = fitted.included.length < events.length;
    const toSeq = cut
      ? fitted.included[fitted.included.length - 1].seq
      : Math.max(this.deps.feed.maxSeq(), current.reportedThroughSeq);
    // Nothing past the cursor (a briefing with nothing new): the digest covers no seq at all.
    const covers = toSeq > current.reportedThroughSeq;
    const outbox: OutboxRecord = {
      messageId: `op-digest-${randomUUID()}`,
      agentId: operator.id,
      text: fitted.text,
      fromSeq: covers ? fromSeq : null,
      toSeq: covers ? toSeq : null,
      eventCount: fitted.included.length,
      kind,
      attempts: 0,
      lastAttemptAt: null,
      createdAt: new Date().toISOString(),
      state: "prepared",
    };
    await this.deps.store.mutate((draft) => {
      if (draft.outbox) throw new Error("outbox busy");
      if (draft.reportedThroughSeq !== current.reportedThroughSeq) throw new Error("cursor moved");
      draft.outbox = outbox;
      if (kind === "periodic" || kind === "manual") draft.lastPeriodicAt = new Date().toISOString();
      if (kind === "manual") draft.manualBriefAt = null;
    });
    this.deps.emitStatus();
    await this.attempt(outbox);
  }

  private wakeLater(): void {
    this.scheduleAt(Date.now() + FALLBACK_INTERVAL_MS);
  }

  /**
   * Shared by a new digest and a retry: settings, pause, reattachment, a confirmed environment
   * check, and an idle operator with the expected options. A manual briefing ignores `enabled`.
   */
  private async prepareToSend(paseo: PaseoApi, operatorId: string, manual: boolean): Promise<boolean> {
    if (!manual && !this.deps.settings().enabled) return false;
    if (this.deps.env.isPaused()) return false;
    if (this.deps.needsReattach()) {
      await this.deps.reattach();
      return false;
    }
    const outcome = await this.deps.env.check(ENV_CHECK_TIMEOUT_MS);
    if (outcome !== "confirmed") return false;
    return this.operatorReady(paseo, operatorId);
  }

  /** Synchronous: nothing changed since `prepareToSend` that would forbid sending now. */
  private stillClear(operatorId: string, manual: boolean): boolean {
    const operator = this.deps.store.get().operator;
    return (
      !this.stopped &&
      this.deps.paseo() !== null &&
      operator?.id === operatorId &&
      operator.status === "active" &&
      (manual || this.deps.settings().enabled) &&
      !this.deps.needsReattach() &&
      !this.deps.operatorBusy() &&
      this.deps.env.isConfirmedNow()
    );
  }

  /** Active, not archived, idle or closed with no running turn, and the expected options. */
  private async operatorReady(paseo: PaseoApi, operatorId: string): Promise<boolean> {
    const mark = this.deps.runtimeMark();
    const snapshot = await paseo.agents.ref(operatorId).refresh().catch(() => undefined);
    if (snapshot === undefined) return false;
    if (snapshot === null) {
      await this.deps.operator.retire(operatorId, "오퍼레이터 에이전트를 찾을 수 없습니다");
      return false;
    }
    const agent = snapshot.agent;
    this.deps.setOperatorRuntime(agent.status, mark);
    if (agent.archivedAt) {
      await this.deps.operator.retire(operatorId, null);
      return false;
    }
    const refusal = await this.deps.checkOperatorOptions(agent.options);
    if (refusal) return false;
    if ((agent.status !== "idle" && agent.status !== "closed") || agent.activeTurn) return false;
    return true;
  }

  /**
   * A prepared digest waits, attempts unchanged, until the same conditions as a new digest hold.
   * It ends as `unknown` when its recipient is no longer the active operator or after 3 attempts.
   */
  private async continueOutbox(outbox: OutboxRecord): Promise<void> {
    const operator = this.deps.store.get().operator;
    if (!operator || operator.id !== outbox.agentId || operator.status === "retired") {
      await this.finalize(outbox, "unknown");
      return;
    }
    if (outbox.attempts >= MAX_SEND_ATTEMPTS) {
      await this.finalize(outbox, "unknown");
      return;
    }
    if (outbox.lastAttemptAt) {
      const next = Date.parse(outbox.lastAttemptAt) + RETRY_INTERVAL_MS;
      if (next > Date.now()) {
        this.scheduleAt(next);
        return;
      }
    }
    const paseo = this.deps.paseo();
    if (!paseo) return;
    // A manual briefing request lets a held automatic digest go out first, even with automatic
    // reports off; the briefing follows once it ends.
    const allowDisabled = this.allowsDisabled(outbox);
    if (!(await this.prepareToSend(paseo, outbox.agentId, allowDisabled))) return;
    await this.attempt(outbox, allowDisabled);
  }

  /**
   * The attempt count is written before each send, so a restart continues counting. The send
   * goes out only if the synchronous check after that write still passes; otherwise the
   * attempt is given back.
   */
  private allowsDisabled(outbox: OutboxRecord): boolean {
    return outbox.kind === "manual" || this.deps.store.get().manualBriefAt !== null;
  }

  private async attempt(outbox: OutboxRecord, allowDisabled = outbox.kind === "manual"): Promise<void> {
    const paseo = this.deps.paseo();
    if (!paseo) return;
    const attempts = outbox.attempts + 1;
    const previousAttemptAt = outbox.lastAttemptAt;
    await this.deps.store.mutate((draft) => {
      if (draft.outbox?.messageId !== outbox.messageId) throw new Error("outbox changed");
      draft.outbox.attempts = attempts;
      draft.outbox.lastAttemptAt = new Date().toISOString();
    });
    if (!this.stillClear(outbox.agentId, allowDisabled)) {
      try {
        await this.deps.store.mutate((draft) => {
          if (draft.outbox?.messageId !== outbox.messageId) return;
          draft.outbox.attempts = attempts - 1;
          draft.outbox.lastAttemptAt = previousAttemptAt;
        });
        this.deps.noteProblem("attempt-rollback", null);
      } catch (error) {
        // The attempt counts although nothing was sent; the limit is reached sooner, never later.
        const message = `발송하지 않은 시도의 횟수를 되돌리지 못했습니다: ${errorMessage(error)}`;
        this.deps.log(message);
        this.deps.noteProblem("attempt-rollback", message);
      }
      return;
    }
    try {
      await paseo.agents.ref(outbox.agentId).send(outbox.text, {
        activeTurnBehavior: "queue",
        messageId: outbox.messageId,
      });
    } catch (error) {
      const kind = classifyRequestError(error, "send");
      this.deps.log(`digest send failed (${kind}, attempt ${attempts}): ${errorMessage(error)}`);
      if (kind === "unknown") return this.finalize(outbox, "unknown");
      if (kind === "conflict") return this.finalize(outbox, "conflict");
      if (kind === "rejected") {
        // A rejection only says nothing was applied by this attempt. An earlier attempt of the
        // same message whose result was lost may have been applied, so the batch is unknown.
        if (attempts > 1) return this.finalize(outbox, "unknown");
        this.rejectedUntil = Date.now() + REJECT_BACKOFF_MS;
        return this.finalize(outbox, "rejected");
      }
      if (attempts >= MAX_SEND_ATTEMPTS) return this.finalize(outbox, "unknown");
      this.scheduleAt(Date.now() + RETRY_INTERVAL_MS);
      return;
    }
    await this.finalize(outbox, "accepted");
  }

  private pruneKnownResolved(events: readonly OperatorEvent[]): void {
    const keep = new Set(
      events
        .filter((e) => e.kind === "permission_requested" && e.permission)
        .map((e) => permissionKey(e.agentId, e.permission!.requestId)),
    );
    for (const key of this.knownResolved) if (!keep.has(key)) this.knownResolved.delete(key);
  }

  /** History, outbox, and cursor change in one write. */
  private async finalize(outbox: OutboxRecord, result: BatchRecord["state"]): Promise<void> {
    await this.deps.store.mutate((draft) => {
      if (draft.outbox?.messageId !== outbox.messageId) return;
      const now = new Date().toISOString();
      draft.batches.push({
        messageId: outbox.messageId,
        agentId: outbox.agentId,
        fromSeq: outbox.fromSeq,
        toSeq: outbox.toSeq,
        eventCount: outbox.eventCount,
        kind: outbox.kind,
        state: result,
        turn: null,
        closedAt: now,
        acknowledged: false,
      });
      draft.outbox = null;
      if (result !== "rejected") {
        // The cursor moves only over seqs this digest covered.
        if (outbox.toSeq !== null) draft.reportedThroughSeq = Math.max(draft.reportedThroughSeq, outbox.toSeq);
        draft.lastDispatchAt = now;
      }
      enforceBatchRetention(draft);
    });
    this.deps.emitBatches();
    this.deps.emitStatus();
    this.wake("finalized");
  }

  /**
   * An operator turn ended. Batches whose message was among its input rows record the outcome.
   * A batch still in the outbox (not yet `accepted`) is left alone.
   */
  async recordOperatorTurn(inputMessageIds: readonly string[], outcome: "completed" | "failed" | "canceled"): Promise<void> {
    const ids = new Set(inputMessageIds);
    let changed = false;
    await this.deps.store.mutate((draft) => {
      for (const batch of draft.batches) {
        if (batch.state !== "accepted" || batch.turn !== null || !ids.has(batch.messageId)) continue;
        batch.turn = outcome;
        changed = true;
      }
      if (changed) enforceBatchRetention(draft);
    });
    if (changed) this.deps.emitBatches();
  }

  async acknowledgeBatches(messageIds: readonly string[], droppedVersion: number | null): Promise<number> {
    const ids = new Set(messageIds);
    let cleared = 0;
    await this.deps.store.mutate((draft) => {
      for (const batch of draft.batches) {
        if (ids.has(batch.messageId) && batchIsUnresolved(batch)) {
          batch.acknowledged = true;
          cleared += 1;
        }
      }
      if (droppedVersion !== null && droppedVersion === draft.droppedUnresolved.version && draft.droppedUnresolved.count > 0) {
        cleared += draft.droppedUnresolved.count;
        draft.droppedUnresolved = { count: 0, fromSeq: null, toSeq: null, version: draft.droppedUnresolved.version + 1 };
      }
      enforceBatchRetention(draft);
    });
    this.deps.emitBatches();
    this.deps.emitStatus();
    return cleared;
  }

  /** Why a manual briefing requested now would wait, or null when it can go out normally. */
  manualWaitReason(): string | null {
    const state = this.deps.store.get();
    if (!this.deps.feedReady()) return "피드 기록을 시작하지 못해 보고를 보류하고 있습니다. 플러그인 문제를 확인해 주세요.";
    if (this.deps.env.isPaused()) return "일시 중지 중이라 재개된 뒤에 보냅니다.";
    if (state.outbox && state.outbox.kind !== "manual") {
      return "보내지 못한 묶음이 남아 있어, 그것을 먼저 보낸 뒤 브리핑을 보냅니다.";
    }
    if (this.deps.needsReattach()) return "전용 도구를 다시 붙인 뒤에 보냅니다.";
    return null;
  }

  async requestManualBrief(): Promise<void> {
    await this.deps.store.mutate((draft) => {
      draft.manualBriefAt = new Date().toISOString();
    });
    this.wake("manual");
  }
}

/**
 * Unresolved batches stay until the user acknowledges them, at most 200; older ones are dropped
 * and counted with their seq range. Other batches keep the latest 50.
 */
export function enforceBatchRetention(draft: PersistedState): void {
  const unresolved = draft.batches.filter(batchIsUnresolved);
  if (unresolved.length > MAX_UNRESOLVED_BATCHES) {
    const drop = unresolved.slice(0, unresolved.length - MAX_UNRESOLVED_BATCHES);
    const dropped = draft.droppedUnresolved;
    for (const batch of drop) {
      dropped.count += 1;
      // A batch that covered no seq counts, but adds nothing to the seq range.
      if (batch.fromSeq === null || batch.toSeq === null) continue;
      dropped.fromSeq = dropped.fromSeq === null ? batch.fromSeq : Math.min(dropped.fromSeq, batch.fromSeq);
      dropped.toSeq = dropped.toSeq === null ? batch.toSeq : Math.max(dropped.toSeq, batch.toSeq);
    }
    dropped.version += 1;
    const dropIds = new Set(drop.map((b) => b.messageId));
    draft.batches = draft.batches.filter((b) => !dropIds.has(b.messageId));
  }
  const resolved = draft.batches.filter((b) => !batchIsUnresolved(b));
  if (resolved.length > MAX_RESOLVED_BATCHES) {
    const dropIds = new Set(resolved.slice(0, resolved.length - MAX_RESOLVED_BATCHES).map((b) => b.messageId));
    draft.batches = draft.batches.filter((b) => !dropIds.has(b.messageId));
  }
}
