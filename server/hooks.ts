import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { NewEvent } from "./feed";
import { OPERATOR_ROLE_KEY } from "./operator-agent";
import { permissionCommand } from "./permissions";
import { readTurn } from "./turn-summary";

export interface HookTarget {
  keepPaseo(paseo: PaseoApi): void;
  isOperator(agent: Pick<PluginHookAgent, "id" | "metadata">): boolean;
  /** Null when the event could not be recorded. */
  record(event: NewEvent): { seq: number } | null;
  onOperatorTurnStarted(agentId: string, turnId: string | null): void;
  onOperatorTurnEnded(agentId: string, turnId: string | null, outcome: "completed" | "failed" | "canceled"): Promise<void>;
  onOperatorArchived(agentId: string): Promise<void>;
  /** Links actions to a finished turn. See `ActionManager.linkTurn`. */
  linkTurn(agentId: string, inputMessageIds: readonly string[]): Promise<{ linked: string[]; awaiting: string[] }>;
  /** Creations still executing: their result decides later whether this event is linked. */
  holdCreateLinks(actionIds: readonly string[], agentId: string, eventSeq: number): Promise<void>;
  openOperatorSession(request: PluginSessionOpenRequest): Promise<PluginSessionOpenRequest | undefined>;
}

function base(agent: PluginHookAgent) {
  return {
    agentId: agent.id,
    agentTitle: agent.title,
    workspaceId: agent.workspaceId,
    provider: agent.provider,
    permission: null,
    directiveActionIds: [] as string[],
    omitted: null,
    turnId: null as string | null,
    text: null as string | null,
  };
}

export function isOperatorMetadata(agent: Pick<PluginHookAgent, "metadata">): boolean {
  return agent.metadata?.[OPERATOR_ROLE_KEY] === "operator";
}

/**
 * Turns hook notifications into feed events. The operator's own events only update its state.
 * Background agents report to the agent that created them and stay out of the feed.
 */
export function registerHooks(server: PluginServerContext, target: HookTarget): void {
  server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    target.keepPaseo(paseo);
    if (target.isOperator(agent)) target.onOperatorTurnStarted(agent.id, turnId);
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    target.keepPaseo(paseo);
    if (target.isOperator(agent)) {
      await target.onOperatorTurnEnded(agent.id, turnId, outcome.kind);
      return;
    }
    if (agent.background) return;
    if (outcome.kind === "canceled") {
      // No directive result is attached to a canceled turn.
      target.record({ ...base(agent), kind: "turn_canceled", turnId, text: outcome.reason, digest: "none" });
      return;
    }
    const summary = await readTurn(paseo, agent.id, turnId);
    const link = await target.linkTurn(agent.id, summary.inputMessageIds);
    const linked = link.linked;
    // Recorded at once. A creation whose first turn ended before its result was stored is held:
    // when the result is stored and the new agent is this one, the card and this event are linked.
    const event =
      outcome.kind === "failed"
        ? target.record({
            ...base(agent),
            kind: "turn_failed",
            turnId,
            text: outcome.error.message,
            digest: "urgent",
            directiveActionIds: linked,
          })
        : target.record({
            ...base(agent),
            kind: "turn_completed",
            turnId,
            text: summary.excerpt,
            // A turn that carried a user-approved directive is reported with the urgent delay.
            digest: linked.length > 0 ? "urgent" : "batch",
            directiveActionIds: linked,
          });
    if (event && link.awaiting.length > 0) await target.holdCreateLinks(link.awaiting, agent.id, event.seq);
  });

  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    target.keepPaseo(paseo);
    if (target.isOperator(agent) || agent.background) return;
    target.record({
      ...base(agent),
      kind: "permission_requested",
      permission: {
        requestId: request.id,
        kind: request.kind,
        name: request.name,
        title: request.title ?? null,
        description: request.description ?? null,
        command: permissionCommand(request),
        resolution: null,
      },
      digest: "urgent",
    });
  });

  server.addHook("agent.permission.after", async ({ agent, requestId, resolution }, { paseo }) => {
    target.keepPaseo(paseo);
    if (target.isOperator(agent) || agent.background) return;
    target.record({
      ...base(agent),
      kind: "permission_resolved",
      permission: {
        requestId,
        kind: "other",
        name: "",
        title: null,
        description: null,
        command: null,
        resolution: resolution.behavior,
      },
      digest: "none",
    });
  });

  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    target.keepPaseo(paseo);
    if (target.isOperator(agent) || agent.background) return;
    target.record({ ...base(agent), kind: "agent_created", digest: "none" });
  });

  server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    target.keepPaseo(paseo);
    if (target.isOperator(agent)) {
      await target.onOperatorArchived(agent.id);
      return;
    }
    if (agent.background) return;
    target.record({ ...base(agent), kind: "agent_archived", digest: "none" });
  });

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    target.keepPaseo(paseo);
    return target.openOperatorSession(request);
  });
}
