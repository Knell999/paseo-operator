import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { CreationSnapshot } from "@getpaseo/protocol/messages";
import {
  ACTION_CARD_KIND,
  ACTION_CARD_VERSION,
  type ActionKind,
  type ActionStatus,
  type ActionView,
} from "../shared/events";
import { errorMessage } from "./mcp-server";
import { classifyRequestError, type RequestOperation } from "./operator-agent";
import type { ActionRecord, StateStore } from "./state";
import { permissionCommand } from "./permissions";

export const ACTION_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_ACTIONS = 5;
const KEEP_FINISHED_ACTIONS = 100;
export const ACTION_MESSAGE_PREFIX = "op-action-";

export interface ActionDeps {
  store: StateStore;
  paseo(): PaseoApi | null;
  log(message: string): void;
  isPaused(): boolean;
  /** The currently active operator, the only one whose proposals may run. */
  activeOperatorId(): string | null;
  /** Runs a bounded environment check; true only when it is `confirmed`. */
  checkEnvironment(): Promise<boolean>;
  /** Synchronous: a confirmed check still stands and nothing is paused. */
  isEnvironmentConfirmed(): boolean;
  /** Refreshes the operator and compares its options. Returns a refusal reason or null. */
  checkOperatorOptions(): Promise<string | null>;
  isOperatorId(id: string): boolean;
  isRetiredOperator(id: string): boolean;
  emitAction(view: ActionView): void;
  /** Marks a recorded feed event as a turn that carried this action's message. */
  markEventDirective(eventSeq: number, actionId: string): void;
}

export type ProposalInput =
  | { kind: "send_prompt"; agentId: string; prompt: string; behavior: "queue" | "steer" | "interrupt" }
  | { kind: "create_agent"; workspaceId: string; provider: string; title: string; prompt: string }
  | { kind: "permission_response"; agentId: string; requestId: string; decision: "allow" | "deny" }
  | { kind: "archive_agent"; agentId: string };

class Refusal extends Error {}

export function toView(action: ActionRecord): ActionView {
  const { cardSynced: _cardSynced, ...view } = action;
  return view;
}

function emptyParams(): ActionView["params"] {
  return {
    prompt: null,
    behavior: null,
    provider: null,
    title: null,
    requestId: null,
    decision: null,
    toolName: null,
    requestTitle: null,
    requestDescription: null,
    command: null,
  };
}

const TERMINAL: readonly ActionStatus[] = ["executed", "failed", "unknown", "rejected", "expired"];

/**
 * Proposals from the operator and their execution. `operator.resolveAction` is the only path
 * that executes; it claims `pending → executing` in `state.json` before anything else.
 */
export class ActionManager {
  /**
   * A target's turn that carried an action's message, seen while the action was still
   * `executing`. Combined with the result once it is stored.
   */
  private readonly earlyTurns = new Map<string, string>();
  /** Turns of possibly-new agents that carried a creation's message before its result was stored. */
  private readonly heldCreates = new Map<string, { agentId: string; eventSeq: number }[]>();

  constructor(private readonly deps: ActionDeps) {}

  views(): ActionView[] {
    return this.deps.store.get().actions.map(toView);
  }

  get(actionId: string): ActionView | null {
    const action = this.deps.store.get().actions.find((item) => item.id === actionId);
    return action ? toView(action) : null;
  }

  /** Validates against the daemon now, stores the proposal, and posts its card. */
  async propose(operatorId: string, input: ProposalInput): Promise<ActionView> {
    const paseo = this.requirePaseo();
    const pendingCount = this.deps.store.get().actions.filter((a) => a.status === "pending").length;
    if (pendingCount >= MAX_PENDING_ACTIONS) {
      throw new Refusal(`승인 대기 중인 제안이 이미 ${MAX_PENDING_ACTIONS}개입니다. 사용자가 처리한 뒤 다시 제안하세요.`);
    }
    const target: ActionView["target"] = { agentId: null, agentTitle: null, workspaceId: null, workspaceName: null };
    const params = emptyParams();
    switch (input.kind) {
      case "send_prompt": {
        const agent = await this.validateAgent(paseo, input.agentId);
        Object.assign(target, { agentId: agent.id, agentTitle: agent.title, workspaceId: agent.workspaceId ?? null });
        params.prompt = input.prompt;
        params.behavior = input.behavior;
        break;
      }
      case "archive_agent": {
        const agent = await this.validateAgent(paseo, input.agentId);
        Object.assign(target, { agentId: agent.id, agentTitle: agent.title, workspaceId: agent.workspaceId ?? null });
        break;
      }
      case "permission_response": {
        const agent = await this.validateAgent(paseo, input.agentId);
        const request = agent.pendingPermissions.find((item) => item.id === input.requestId);
        if (!request) throw new Refusal("그 권한 요청은 지금 대기 중이 아닙니다.");
        if (request.kind !== "tool") {
          throw new Refusal(`종류가 ${request.kind}인 요청은 제안할 수 없습니다. 사용자가 그 에이전트를 직접 열어 답해야 합니다.`);
        }
        Object.assign(target, { agentId: agent.id, agentTitle: agent.title, workspaceId: agent.workspaceId ?? null });
        params.requestId = request.id;
        params.decision = input.decision;
        params.toolName = request.name;
        params.requestTitle = request.title ?? null;
        params.requestDescription = request.description ?? null;
        params.command = permissionCommand(request);
        break;
      }
      case "create_agent": {
        const workspace = await this.validateWorkspace(paseo, input.workspaceId);
        await this.validateModel(paseo, input.provider);
        Object.assign(target, { workspaceId: workspace.id, workspaceName: workspace.title ?? workspace.name });
        params.provider = input.provider;
        params.title = input.title;
        params.prompt = input.prompt;
        break;
      }
    }
    const now = Date.now();
    const action: ActionRecord = {
      id: randomUUID(),
      kind: input.kind as ActionKind,
      status: "pending",
      operatorId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ACTION_TTL_MS).toISOString(),
      resolvedAt: null,
      target,
      params,
      result: null,
      link: null,
      cardSynced: false,
    };
    await this.deps.store.mutate((draft) => {
      // After the target lookups: the proposer is still the active operator and nothing is paused.
      if (operatorId !== this.deps.activeOperatorId()) throw new Refusal("오퍼레이터가 더 이상 활성 상태가 아니라 제안을 저장하지 않았습니다.");
      if (draft.pauseReasons.length > 0) throw new Refusal("일시 중지 중이라 제안을 저장하지 않았습니다.");
      if (draft.actions.filter((a) => a.status === "pending").length >= MAX_PENDING_ACTIONS) {
        throw new Refusal(`승인 대기 중인 제안이 이미 ${MAX_PENDING_ACTIONS}개입니다.`);
      }
      draft.actions.push(action);
      pruneActions(draft.actions);
    });
    this.deps.emitAction(toView(action));
    await this.syncCard(action.id);
    return toView(action);
  }

  /** `operator.resolveAction`. */
  async resolve(actionId: string, decision: "execute" | "reject"): Promise<{ status: ActionStatus; message: string }> {
    // Refused before the claim while paused, so the card can still be executed after the check.
    if (decision === "execute" && this.deps.isPaused()) {
      const current = this.get(actionId);
      if (current?.status === "pending") {
        return { status: "pending", message: "일시 중지 중이라 실행할 수 없습니다. 격리 재확인 뒤에 다시 눌러 주세요." };
      }
    }
    // A proposal from an operator that is no longer the active one does not run.
    const proposer = this.get(actionId);
    if (proposer?.status === "pending" && proposer.operatorId !== this.deps.activeOperatorId()) {
      await this.expireForOperator(proposer.operatorId);
      return { status: "expired", message: "제안한 오퍼레이터가 보관되어 만료된 제안입니다." };
    }
    // The environment check comes before the claim: an unconfirmed check leaves the card waiting.
    if (decision === "execute" && proposer?.status === "pending" && !(await this.deps.checkEnvironment())) {
      return { status: "pending", message: "환경 지문을 확인하지 못해 실행하지 않았습니다. 잠시 뒤 다시 눌러 주세요." };
    }
    const claim = await this.deps.store.mutate((draft) => {
      const action = draft.actions.find((item) => item.id === actionId);
      if (!action) return { claimed: false as const, status: "failed" as ActionStatus, message: "없는 제안입니다." };
      if (action.status !== "pending") {
        return { claimed: false as const, status: action.status, message: `이미 처리된 제안입니다 (${statusText(action.status)}).` };
      }
      const now = new Date();
      if (now.getTime() > Date.parse(action.expiresAt)) {
        Object.assign(action, { status: "expired", resolvedAt: now.toISOString(), cardSynced: false });
        return { claimed: false as const, status: "expired" as ActionStatus, message: "10분이 지나 만료된 제안입니다." };
      }
      if (decision === "reject") {
        Object.assign(action, { status: "rejected", resolvedAt: now.toISOString(), cardSynced: false });
        return { claimed: false as const, status: "rejected" as ActionStatus, message: "거부했습니다." };
      }
      // After the checks above awaited: a pause, a new operator, or an unconfirmed environment
      // that arrived meanwhile leaves the card waiting instead of claiming it.
      if (draft.pauseReasons.length > 0 || action.operatorId !== this.deps.activeOperatorId() || !this.deps.isEnvironmentConfirmed()) {
        return { claimed: false as const, status: "pending" as ActionStatus, message: "확인하는 동안 상태가 바뀌어 실행하지 않았습니다. 다시 눌러 주세요." };
      }
      Object.assign(action, { status: "executing", cardSynced: false });
      return { claimed: true as const, status: "executing" as ActionStatus, message: "" };
    });
    this.afterChange(actionId);
    if (!claim.claimed) return { status: claim.status, message: claim.message };

    return this.runClaimed(actionId);
  }

  private async runClaimed(actionId: string): Promise<{ status: ActionStatus; message: string }> {
    const directiveEvents: number[] = [];
    const action = this.deps.store.get().actions.find((item) => item.id === actionId)!;
    let outcome: { status: ActionStatus; result: NonNullable<ActionView["result"]> };
    try {
      outcome = await this.execute(action);
    } catch (error) {
      outcome = { status: "failed", result: { message: errorMessage(error), createdAgentId: null, firstPromptFailed: false } };
    }
    await this.deps.store.mutate((draft) => {
      const stored = draft.actions.find((item) => item.id === actionId);
      if (!stored || stored.status !== "executing") return;
      Object.assign(stored, {
        status: outcome.status,
        result: outcome.result,
        resolvedAt: new Date().toISOString(),
        cardSynced: false,
      });
      // Read and consumed in the same write that stores the result, so a `linkTurn` or a hold
      // queued before this write is always seen.
      const earlyAgentId = this.earlyTurns.get(actionId);
      this.earlyTurns.delete(actionId);
      if (earlyAgentId && actionTargetId(stored) === earlyAgentId) stored.link = "linked";
      const holds = this.heldCreates.get(actionId) ?? [];
      this.heldCreates.delete(actionId);
      const target = actionTargetId(stored);
      for (const hold of holds) {
        if (target !== null && hold.agentId === target) {
          stored.link = "linked";
          directiveEvents.push(hold.eventSeq);
        }
      }
      // A turn carried the message but the created agent is not that one, or nothing was created.
      if (holds.length > 0 && stored.link === null) stored.link = "unconfirmed";
    });
    for (const seq of directiveEvents) this.deps.markEventDirective(seq, actionId);
    this.afterChange(actionId);
    return { status: outcome.status, message: outcome.result.message };
  }

  private async execute(action: ActionRecord): Promise<{ status: ActionStatus; result: NonNullable<ActionView["result"]> }> {
    const fail = (message: string) => ({
      status: "failed" as ActionStatus,
      result: { message, createdAgentId: null, firstPromptFailed: false },
    });
    if (this.deps.isPaused()) return fail("일시 중지 중이라 실행하지 않았습니다.");
    if (action.operatorId !== this.deps.activeOperatorId()) return fail("제안한 오퍼레이터가 더 이상 활성 상태가 아닙니다.");
    const optionRefusal = await this.deps.checkOperatorOptions();
    if (optionRefusal) return fail(optionRefusal);
    const paseo = this.requirePaseo();
    const messageId = `${ACTION_MESSAGE_PREFIX}${action.id}`;
    const ok = (message: string, extra?: Partial<NonNullable<ActionView["result"]>>) => ({
      status: "executed" as ActionStatus,
      result: { message, createdAgentId: null, firstPromptFailed: false, ...extra },
    });
    const unknownOrFail = (error: unknown, operation: RequestOperation) => {
      const kind = classifyRequestError(error, operation);
      if (kind === "rejected") return fail(`데몬이 거절했습니다: ${errorMessage(error)}`);
      return {
        status: "unknown" as ActionStatus,
        result: { message: `적용됐는지 알 수 없습니다: ${errorMessage(error)}`, createdAgentId: null, firstPromptFailed: false },
      };
    };

    try {
      if (action.kind === "create_agent") {
        await this.validateWorkspace(paseo, action.target.workspaceId ?? "");
      } else {
        const agent = await this.validateAgent(paseo, action.target.agentId ?? "");
        if (action.kind === "permission_response") {
          if (!agent.pendingPermissions.some((item) => item.id === action.params.requestId)) {
            return fail("이미 해소된 권한 요청입니다.");
          }
        }
      }
    } catch (error) {
      return fail(errorMessage(error));
    }

    // Last check after the last await, right before the call that changes another agent.
    if (this.deps.isPaused() || !this.deps.isEnvironmentConfirmed()) {
      return fail("실행 직전에 일시 중지되어 실행하지 않았습니다.");
    }
    if (action.operatorId !== this.deps.activeOperatorId()) {
      return fail("실행 직전에 제안한 오퍼레이터가 보관되어 실행하지 않았습니다.");
    }

    switch (action.kind) {
      case "send_prompt":
        try {
          await paseo.agents.ref(action.target.agentId!).send(action.params.prompt ?? "", {
            activeTurnBehavior: action.params.behavior ?? "queue",
            messageId,
          });
          return ok("전송 요청 접수");
        } catch (error) {
          return unknownOrFail(error, "send");
        }
      case "permission_response":
        try {
          await paseo.agents.ref(action.target.agentId!).respondToPermission({
            requestId: action.params.requestId!,
            response:
              action.params.decision === "allow"
                ? { behavior: "allow" }
                : { behavior: "deny", message: "사용자가 오퍼레이터 카드에서 거부했습니다." },
          });
          return ok("응답 전달됨");
        } catch (error) {
          return unknownOrFail(error, "respond");
        }
      case "archive_agent":
        try {
          await paseo.agents.ref(action.target.agentId!).archive();
          return ok("보관 요청 접수");
        } catch (error) {
          return unknownOrFail(error, "archive");
        }
      case "create_agent": {
        let last: CreationSnapshot | null = null;
        try {
          const handle = await paseo.workspaces.ref(action.target.workspaceId!).agents.create({
            config: { provider: action.params.provider ?? "" },
            title: action.params.title ?? undefined,
            prompt: action.params.prompt ?? undefined,
            idempotencyKey: messageId,
            clientMessageId: messageId,
            onEvent: (snapshot) => {
              last = snapshot;
            },
          });
          return ok("생성됨", { createdAgentId: handle.id });
        } catch (error) {
          const snapshot = last as CreationSnapshot | null;
          // An unknown outcome wins over every other field of the snapshot.
          if (snapshot?.outcomeUnknown) return unknownOrFail(new Error("agent_request_outcome_unknown"), "create");
          if (snapshot?.agentId && snapshot.failedStage === "prompt") {
            return ok("생성됨, 첫 프롬프트 실패", { createdAgentId: snapshot.agentId, firstPromptFailed: true });
          }
          // A failed creation with no agent and a known outcome applied nothing.
          if (snapshot?.phase === "failed" && !snapshot.agentId) {
            return fail(`데몬이 생성을 거절했습니다: ${snapshot.error ?? errorMessage(error)}`);
          }
          return unknownOrFail(error, "create");
        }
      }
    }
  }

  /**
   * A finished turn of `agentId`: links the actions whose message is among the turn's input rows
   * and whose target is that agent. Returns the IDs to mark the event with, and the creations
   * still executing, whose new agent ID (the target) is not known yet; the caller records the
   * event and passes those to `holdCreateLinks`.
   *
   * A send still `executing` names its target up front: the evidence is kept and consumed in the
   * write that stores its result. Executed actions aimed at this agent that are not found stay
   * "연결 미확인".
   */
  async linkTurn(agentId: string, inputMessageIds: readonly string[]): Promise<{ linked: string[]; awaiting: string[] }> {
    const ids = new Set(
      inputMessageIds
        .filter((id) => id.startsWith(ACTION_MESSAGE_PREFIX))
        .map((id) => id.slice(ACTION_MESSAGE_PREFIX.length)),
    );
    const linked: string[] = [];
    const awaiting: string[] = [];
    const changed: string[] = [];
    await this.deps.store.mutate((draft) => {
      for (const action of draft.actions) {
        if (action.kind !== "send_prompt" && action.kind !== "create_agent") continue;
        if (ids.has(action.id)) {
          if (action.status === "executing") {
            if (action.kind === "create_agent") {
              awaiting.push(action.id);
            } else if (action.target.agentId === agentId) {
              this.earlyTurns.set(action.id, agentId);
              linked.push(action.id);
            }
            continue;
          }
          if (action.status !== "executed" && action.status !== "unknown") continue;
          if (actionTargetId(action) !== agentId) continue;
          linked.push(action.id);
          if (action.link !== "linked") {
            action.link = "linked";
            action.cardSynced = false;
            changed.push(action.id);
          }
          continue;
        }
        if (action.status !== "executed" && action.status !== "unknown") continue;
        if (actionTargetId(action) === agentId && action.link === null) {
          action.link = "unconfirmed";
          action.cardSynced = false;
          changed.push(action.id);
        }
      }
    });
    for (const id of changed) this.afterChange(id);
    return { linked, awaiting };
  }

  /**
   * Holds (creation, candidate agent, event) for creations still executing when the candidate's
   * first turn ended. Runs in the store queue, so it is either seen by the result write or sees
   * the stored result itself.
   */
  async holdCreateLinks(actionIds: readonly string[], agentId: string, eventSeq: number): Promise<void> {
    const marked: string[] = [];
    await this.deps.store.mutate((draft) => {
      for (const id of actionIds) {
        const action = draft.actions.find((item) => item.id === id);
        if (!action || action.kind !== "create_agent") continue;
        if (action.status === "executing") {
          this.heldCreates.set(id, [...(this.heldCreates.get(id) ?? []), { agentId, eventSeq }]);
          continue;
        }
        if ((action.status === "executed" || action.status === "unknown") && actionTargetId(action) === agentId) {
          if (action.link !== "linked") {
            action.link = "linked";
            action.cardSynced = false;
          }
          marked.push(id);
        }
      }
    });
    for (const id of marked) {
      this.deps.markEventDirective(eventSeq, id);
      this.afterChange(id);
    }
  }

  /** The operator that proposed these was retired: its waiting proposals no longer run. */
  async expireForOperator(operatorId: string): Promise<void> {
    const expired: string[] = [];
    await this.deps.store.mutate((draft) => {
      const now = new Date().toISOString();
      for (const action of draft.actions) {
        if (action.status !== "pending" || action.operatorId !== operatorId) continue;
        Object.assign(action, {
          status: "expired",
          resolvedAt: now,
          result: { message: "제안한 오퍼레이터가 보관되어 만료됐습니다.", createdAgentId: null, firstPromptFailed: false },
          cardSynced: false,
        });
        expired.push(action.id);
      }
    });
    for (const id of expired) this.afterChange(id);
  }

  /** An action still `executing` when the worker started may or may not have been applied. */
  async recoverOnStart(): Promise<void> {
    if (!this.deps.store.get().actions.some((a) => a.status === "executing")) return;
    await this.deps.store.mutate((draft) => {
      for (const action of draft.actions) {
        if (action.status !== "executing") continue;
        if ((action.kind === "send_prompt" || action.kind === "create_agent") && action.link === null) {
          action.link = "unconfirmed";
        }
        Object.assign(action, {
          status: "unknown",
          resolvedAt: new Date().toISOString(),
          result: {
            message: "실행 도중 플러그인이 다시 시작되어 적용 여부를 알 수 없습니다.",
            createdAgentId: null,
            firstPromptFailed: false,
          },
          cardSynced: false,
        });
      }
    });
  }

  /** Expires pending proposals by server time and retries card updates that failed. */
  async sweep(): Promise<void> {
    // Proposals of an operator that stopped being the active one (also while this plugin was off).
    const active = this.deps.activeOperatorId();
    const stale = new Set(
      this.deps.store
        .get()
        .actions.filter((a) => a.status === "pending" && a.operatorId !== active)
        .map((a) => a.operatorId),
    );
    for (const operatorId of stale) await this.expireForOperator(operatorId);
    const now = Date.now();
    const expired: string[] = [];
    if (this.deps.store.get().actions.some((a) => a.status === "pending" && now > Date.parse(a.expiresAt))) {
      await this.deps.store.mutate((draft) => {
        for (const action of draft.actions) {
          if (action.status === "pending" && now > Date.parse(action.expiresAt)) {
            Object.assign(action, { status: "expired", resolvedAt: new Date(now).toISOString(), cardSynced: false });
            expired.push(action.id);
          }
        }
      });
    }
    for (const id of expired) this.deps.emitAction(this.get(id)!);
    for (const action of this.deps.store.get().actions) {
      if (!action.cardSynced) await this.syncCard(action.id);
    }
  }

  private afterChange(actionId: string): void {
    const view = this.get(actionId);
    if (view) this.deps.emitAction(view);
    void this.syncCard(actionId);
  }

  /** Card updates are best effort: a failure leaves `cardSynced` false for the next sweep. */
  private async syncCard(actionId: string): Promise<void> {
    const action = this.deps.store.get().actions.find((item) => item.id === actionId);
    const paseo = this.deps.paseo();
    if (!action || action.cardSynced || !paseo) return;
    const view = toView(action);
    try {
      if (!this.deps.isRetiredOperator(action.operatorId)) {
        await paseo.agents.ref(action.operatorId).timeline.append({
          type: "plugin",
          id: `action-${action.id}`,
          kind: ACTION_CARD_KIND,
          version: ACTION_CARD_VERSION,
          data: { action: view },
        });
      }
      await this.deps.store.mutate((draft) => {
        const stored = draft.actions.find((item) => item.id === actionId);
        // Only mark synced if nothing changed since this card was drawn.
        if (stored && JSON.stringify(toView(stored)) === JSON.stringify(view)) stored.cardSynced = true;
      });
    } catch (error) {
      this.deps.log(`card update failed for ${actionId}: ${errorMessage(error)}`);
    }
  }

  private requirePaseo(): PaseoApi {
    const paseo = this.deps.paseo();
    if (!paseo) throw new Refusal("Paseo 연결이 아직 없습니다.");
    return paseo;
  }

  private async validateAgent(paseo: PaseoApi, agentId: string) {
    if (!agentId) throw new Refusal("대상 에이전트가 없습니다.");
    if (this.deps.isOperatorId(agentId)) throw new Refusal("오퍼레이터 자신은 대상이 될 수 없습니다.");
    const snapshot = await paseo.agents.ref(agentId).refresh();
    if (!snapshot) throw new Refusal("이 데몬에 없는 에이전트입니다.");
    const agent = snapshot.agent;
    if (agent.archivedAt) throw new Refusal("보관된 에이전트입니다.");
    if (agent.background) throw new Refusal("숨김(background) 에이전트는 대상이 아닙니다.");
    if (agent.metadata?.["operator.role"] === "operator") throw new Refusal("오퍼레이터 에이전트는 대상이 될 수 없습니다.");
    return agent;
  }

  private async validateWorkspace(paseo: PaseoApi, workspaceId: string) {
    if (!workspaceId) throw new Refusal("워크스페이스가 없습니다.");
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    if (!workspace) throw new Refusal("이 데몬에 없는 워크스페이스입니다.");
    if (workspace.archivingAt) throw new Refusal("보관 중인 워크스페이스입니다.");
    if (workspace.background) throw new Refusal("숨김 워크스페이스에는 만들 수 없습니다.");
    return workspace;
  }

  private async validateModel(paseo: PaseoApi, providerModel: string): Promise<void> {
    const slash = providerModel.indexOf("/");
    if (slash <= 0 || slash === providerModel.length - 1) {
      throw new Refusal("프로바이더/모델은 claude/claude-sonnet-5-5 같은 형식이어야 합니다.");
    }
    const provider = providerModel.slice(0, slash);
    const model = providerModel.slice(slash + 1);
    const result = await paseo.providers.listModels(provider);
    const models = (result as { models?: { id: string; aliases?: string[] }[] }).models ?? [];
    if (!models.some((item) => item.id === model || item.aliases?.includes(model))) {
      throw new Refusal(`${provider} 프로바이더에 ${model} 모델이 없습니다.`);
    }
  }
}

export function statusText(status: ActionStatus): string {
  switch (status) {
    case "pending":
      return "승인 대기 중";
    case "executing":
      return "실행 중";
    case "executed":
      return "실행됨";
    case "failed":
      return "실패";
    case "unknown":
      return "결과 불명";
    case "rejected":
      return "거부됨";
    case "expired":
      return "만료됨";
  }
}

function pruneActions(actions: ActionRecord[]): void {
  const finished = actions.filter((a) => TERMINAL.includes(a.status));
  if (finished.length <= KEEP_FINISHED_ACTIONS) return;
  const drop = new Set(finished.slice(0, finished.length - KEEP_FINISHED_ACTIONS).map((a) => a.id));
  for (let i = actions.length - 1; i >= 0; i -= 1) if (drop.has(actions[i].id)) actions.splice(i, 1);
}

function actionTargetId(action: ActionRecord): string | null {
  return action.kind === "create_agent" ? (action.result?.createdAgentId ?? null) : action.target.agentId;
}
