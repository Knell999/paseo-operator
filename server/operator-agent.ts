import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { CreationSnapshot } from "@getpaseo/protocol/messages";
import { DEFAULT_OPERATOR_MODEL } from "../shared/settings";
import { errorMessage } from "./mcp-server";
import { PASEO_BUILTIN_TOOL_NAMES } from "./paseo-tool-names";
import { ensurePrivateDir, type OperatorCreateRequest, type StateStore, WORKSPACE_DIR } from "./state";
import { OPERATOR_SYSTEM_PROMPT } from "./system-prompt";

export const OPERATOR_ROLE_KEY = "operator.role";
export const OPERATOR_MCP_SERVER = "operator";

/**
 * Settled by the isolation measurement (implementation step 2) on Paseo 0.18.2 with Claude Code
 * 2.1.334: no built-in tools, only MCP servers Paseo passes in, no skills or slash commands.
 * `--restricted` is not usable: Paseo always passes `--allow-dangerously-skip-permissions`,
 * and Claude Code then exits with "bypassPermissions not supported in restricted mode".
 */
export const OPERATOR_EXTRA_ARGS: Record<string, string | null> = {
  tools: "",
  "strict-mcp-config": null,
  "disable-slash-commands": null,
  // Hooks from user, project, and plugin settings run host code on every prompt; turn them off.
  settings: '{"disableAllHooks":true}',
};

export const OPERATOR_DISALLOWED_TOOLS: string[] = [
  "mcp__paseo",
  "mcp__paseo__*",
  ...PASEO_BUILTIN_TOOL_NAMES.map((name) => `mcp__paseo__${name}`),
];

export function operatorAllowedTools(toolNames: readonly string[]): string[] {
  return toolNames.map((name) => `mcp__${OPERATOR_MCP_SERVER}__${name}`);
}

export type RequestErrorKind = "unknown" | "conflict" | "transient" | "rejected";

export type RequestOperation = "send" | "respond" | "archive" | "create";

/**
 * Errors that are known, for that operation, to be thrown before anything is applied
 * (Paseo 0.18.2). Anything else after the call went out is `unknown`.
 * - `send`: the daemon resolves the agent before the message is dispatched:
 *   "Agent not found: <id>", "Agent identifier cannot be empty", "... is ambiguous".
 * - `respond`: Claude looks the request up before removing it:
 *   "No pending permission request with id".
 * - `archive`: none. "Agent not found: <id>" is also thrown after the archive is carried out.
 * - `create`: none from messages; the creation snapshot decides (see the callers).
 * A `ZodError` alone does not say whether request or response validation failed.
 */
function isDefinitiveRejection(error: unknown, operation: RequestOperation): boolean {
  const message = errorMessage(error);
  if (operation === "send") {
    if (/Agent not found: /.test(message) && !/after (archive|detach)/.test(message)) return true;
    if (/Agent identifier cannot be empty/.test(message)) return true;
    if (/Agent identifier ".*" is ambiguous/.test(message)) return true;
  }
  if (operation === "respond" && /No pending permission request with id/.test(message)) return true;
  return false;
}

/**
 * Only errors known to happen before anything was applied are `rejected`. Connection failures
 * are `transient` (the same key may be sent again). Everything else is `unknown`.
 */
export function classifyRequestError(error: unknown, operation: RequestOperation): RequestErrorKind {
  const message = errorMessage(error);
  if (message.includes("request_outcome_unknown")) return "unknown";
  if (message.includes("request_key_conflict")) return "conflict";
  if (isDefinitiveRejection(error, operation)) return "rejected";
  const name = (error as { name?: string })?.name ?? "";
  if (
    name === "DaemonConnectionError" ||
    /timed out|timeout|Transport not connected|disconnected|ECONN|socket hang up/i.test(message)
  ) {
    return "transient";
  }
  return "unknown";
}

function sameSet(a: unknown, b: readonly string[]): boolean {
  if (!Array.isArray(a)) return false;
  const left = [...a].map(String).sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameRecord(a: unknown, b: Record<string, string | null>): boolean {
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  const left = Object.entries(a as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y));
  const right = Object.entries(b).sort(([x], [y]) => x.localeCompare(y));
  return (
    left.length === right.length &&
    left.every(([key, value], index) => key === right[index][0] && value === right[index][1])
  );
}

/** Compares the operator's effective options with what the plugin created it with. */
export function optionsMismatch(options: unknown, allowedTools: readonly string[]): string | null {
  const record = (options ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  if (!sameSet(record.disallowedTools, OPERATOR_DISALLOWED_TOOLS)) problems.push("disallowedTools");
  if (!sameRecord(record.extraArgs, OPERATOR_EXTRA_ARGS)) problems.push("extraArgs");
  if (!sameSet(record.allowedTools, allowedTools)) problems.push("allowedTools");
  // A separate `settings` option can replace `extraArgs.settings` (and with it disableAllHooks):
  // on a model without fast mode Paseo hands `settings` to the SDK as is.
  if (record.settings !== undefined) problems.push("settings");
  return problems.length > 0 ? problems.join(", ") : null;
}

/**
 * Lifecycle: creating → active → retired, or creating → retired. The ID and creation key are
 * chosen and stored with the whole request before `agents.create`, so a restart replays the same
 * request instead of creating a second operator.
 */
export class OperatorAgent {
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly store: StateStore,
    private readonly paseo: () => PaseoApi | null,
    private readonly model: () => string,
    private readonly toolNames: readonly string[],
    private readonly log: (message: string) => void,
    private readonly onRetired: (operatorId: string) => void,
    private readonly onChange: () => void,
  ) {}

  currentId(): string | null {
    const operator = this.store.get().operator;
    return operator && operator.status !== "retired" ? operator.id : null;
  }

  activeId(): string | null {
    const operator = this.store.get().operator;
    return operator?.status === "active" ? operator.id : null;
  }

  isOperatorId(id: string): boolean {
    const state = this.store.get();
    return state.operator?.id === id || state.retiredIds.includes(id);
  }

  /** "오퍼레이터 시작". Concurrent calls share one promise. */
  ensure(): Promise<void> {
    this.inflight ??= this.doEnsure().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** Called at startup: a `creating` record left by a previous worker is replayed as stored. */
  recover(): Promise<void> {
    if (this.store.get().operator?.status !== "creating") return Promise.resolve();
    return this.ensure();
  }

  private async doEnsure(): Promise<void> {
    if (this.store.get().pauseReasons.some((reason) => reason.code === "state_corrupt")) {
      throw new Error("기록이 손상되어 멈춰 있습니다. \"새 기록으로 시작\"을 먼저 눌러 주세요.");
    }
    const paseo = this.paseo();
    if (!paseo) throw new Error("Paseo 연결이 아직 없습니다. 잠시 후 다시 시도해 주세요.");
    const operator = this.store.get().operator;
    if (operator?.status === "creating") {
      await this.create(paseo, operator.request);
      return;
    }
    if (operator?.status === "active") {
      const snapshot = await paseo.agents.ref(operator.id).refresh().catch(() => undefined);
      if (snapshot === undefined) return; // Unknown; keep it.
      if (snapshot === null) {
        await this.retire(operator.id, "오퍼레이터 에이전트를 찾을 수 없습니다");
      } else if (snapshot.agent.archivedAt) {
        await this.retire(operator.id, null);
      } else {
        return;
      }
    }
    ensurePrivateDir(WORKSPACE_DIR);
    // Finds the existing workspace for the directory, so each start does not add a workspace.
    const workspace = await paseo.workspaces.open(WORKSPACE_DIR);
    const request = this.buildRequest(workspace.id);
    await this.store.mutate((draft) => {
      if (draft.operator && draft.operator.status !== "retired") {
        throw new Error("이미 오퍼레이터가 있습니다");
      }
      if (draft.operator) pushRetired(draft.retiredIds, draft.operator.id);
      draft.operator = {
        id: request.agentId,
        key: request.idempotencyKey,
        status: "creating",
        request,
        createdAt: new Date().toISOString(),
        retiredAt: null,
        note: null,
        lastError: null,
      };
    });
    this.onChange();
    await this.create(paseo, request);
  }

  /**
   * The effective options the request would run with, checked right before every creation
   * request, new or replayed: the first open must already be protected.
   */
  private async precheckOptions(paseo: PaseoApi, request: OperatorCreateRequest): Promise<string | null> {
    try {
      const draft = await paseo.providers.listControls({
        provider: request.config.provider,
        cwd: request.cwd,
        modeId: request.config.modeId,
        providerOptions: request.config.options,
      });
      if (draft.error) return `오퍼레이터 옵션을 미리 확인하지 못했습니다: ${draft.error}`;
      const mismatch = optionsMismatch(draft.options, request.config.options.allowedTools);
      return mismatch
        ? `이 설정으로는 오퍼레이터의 도구 제한이 지켜지지 않습니다(${mismatch}). config.json의 Claude 프로바이더 기본 옵션을 확인해 주세요.`
        : null;
    } catch (error) {
      return `오퍼레이터 옵션을 미리 확인하지 못했습니다: ${errorMessage(error)}`;
    }
  }

  private async create(paseo: PaseoApi, request: OperatorCreateRequest): Promise<void> {
    const refusal = await this.precheckOptions(paseo, request);
    if (refusal) {
      // The ID and key stay; nothing is sent and the record stays `creating` until a retry passes.
      await this.store
        .mutate((draft) => {
          if (draft.operator?.id === request.agentId && draft.operator.status === "creating") {
            draft.operator.lastError = refusal;
          }
        })
        .catch(() => undefined);
      this.onChange();
      throw new Error(refusal);
    }
    // After the last await: the record is still this `creating` one and nothing blocks creation.
    const current = this.store.get();
    if (current.operator?.id !== request.agentId || current.operator.status !== "creating") {
      throw new Error("오퍼레이터 기록이 바뀌어 생성을 멈췄습니다.");
    }
    if (current.pauseReasons.some((reason) => reason.code === "state_corrupt")) {
      throw new Error("기록이 손상되어 멈춰 있습니다. \"새 기록으로 시작\"을 먼저 눌러 주세요.");
    }
    let last: CreationSnapshot | null = null;
    try {
      const { workspaceId, cwd: _cwd, ...options } = request;
      const onEvent = (snapshot: CreationSnapshot) => {
        last = snapshot;
      };
      if (workspaceId) await paseo.workspaces.ref(workspaceId).agents.create({ ...options, onEvent });
      else await paseo.agents.create({ ...request, onEvent });
    } catch (error) {
      const snapshot = last as CreationSnapshot | null;
      // A failed creation with no agent and a known outcome applied nothing.
      const definite = snapshot?.phase === "failed" && !snapshot.outcomeUnknown && !snapshot.agentId;
      const kind = snapshot?.outcomeUnknown ? "unknown" : definite ? "rejected" : classifyRequestError(error, "create");
      this.log(`operator create failed (${kind}): ${errorMessage(error)}`);
      if (kind === "transient") {
        // Left as `creating`; "다시 시도" or the next start replays the same request and key.
        const message = `연결 문제로 생성 결과를 받지 못했습니다. 다시 시도하면 같은 요청을 이어서 처리합니다: ${errorMessage(error)}`;
        await this.store
          .mutate((draft) => {
            if (draft.operator?.id === request.agentId && draft.operator.status === "creating") {
              draft.operator.lastError = message;
            }
          })
          .catch(() => undefined);
        this.onChange();
        throw new Error(message);
      }
      if (kind === "unknown" || kind === "conflict") {
        await this.retire(request.agentId, `생성 결과를 알 수 없습니다 (${errorMessage(error)}). 새로 시작하면 새 오퍼레이터를 만듭니다.`);
        throw new Error(`생성 결과를 알 수 없습니다: ${errorMessage(error)}`);
      }
      await this.store.mutate((draft) => {
        if (draft.operator?.id === request.agentId && draft.operator.status === "creating") {
          draft.operator = null;
        }
      });
      this.onChange();
      throw new Error(`오퍼레이터를 만들지 못했습니다: ${errorMessage(error)}`);
    }
    await this.store.mutate((draft) => {
      // An archive observed before the response keeps the ID retired.
      if (draft.operator?.id === request.agentId && draft.operator.status === "creating") {
        draft.operator.status = "active";
        draft.operator.lastError = null;
      }
    });
    this.onChange();
  }

  async retire(operatorId: string, note: string | null): Promise<void> {
    let changed = false;
    await this.store.mutate((draft) => {
      if (draft.operator?.id !== operatorId || draft.operator.status === "retired") return;
      draft.operator.status = "retired";
      draft.operator.retiredAt = new Date().toISOString();
      draft.operator.note = note;
      pushRetired(draft.retiredIds, operatorId);
      // A new operator is checked on its own.
      draft.pauseReasons = draft.pauseReasons.filter((reason) => reason.code !== "options_mismatch");
      changed = true;
    });
    if (!changed) return;
    this.log(`operator ${operatorId} retired`);
    this.onRetired(operatorId);
    this.onChange();
  }

  buildRequest(workspaceId: string | null): OperatorCreateRequest {
    ensurePrivateDir(WORKSPACE_DIR);
    const agentId = randomUUID();
    return {
      workspaceId,
      agentId,
      idempotencyKey: `operator-create-${agentId}`,
      cwd: WORKSPACE_DIR,
      title: "오퍼레이터",
      labels: { [OPERATOR_ROLE_KEY]: "operator" },
      metadata: { [OPERATOR_ROLE_KEY]: "operator" },
      config: {
        provider: `claude/${this.model() || DEFAULT_OPERATOR_MODEL}`,
        modeId: "default",
        systemPrompt: OPERATOR_SYSTEM_PROMPT,
        options: {
          allowedTools: operatorAllowedTools(this.toolNames),
          disallowedTools: OPERATOR_DISALLOWED_TOOLS,
          extraArgs: OPERATOR_EXTRA_ARGS,
        },
      },
    };
  }
}

function pushRetired(list: string[], id: string): void {
  if (!list.includes(id)) list.push(id);
  if (list.length > 100) list.splice(0, list.length - 100);
}
