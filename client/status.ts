import type { PluginAgentSnapshot, PluginTheme } from "@getpaseo/plugin";
import type { OperatorStatus } from "../shared/events";
import { strings } from "./strings";

export type ColorToken = keyof PluginTheme["colors"];

// Copied from workspace-dashboard/client/status.ts.
export type SessionStatusKey =
  | "permission"
  | "error"
  | "running"
  | "background"
  | "attention"
  | "idle"
  | "closed";

type SessionFields = Pick<
  PluginAgentSnapshot,
  "status" | "requiresAttention" | "attentionReason" | "backgroundWork"
>;

/** First match wins. A running session's stale error reason does not hide that it is running. */
export function classifySession(agent: SessionFields): SessionStatusKey {
  if (agent.attentionReason === "permission") return "permission";
  if (agent.status === "error") return "error";
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.requiresAttention && agent.attentionReason === "error") return "error";
  if (agent.backgroundWork.count > 0) return "background";
  if (agent.requiresAttention) return "attention";
  return agent.status;
}

export const SESSION_STATUS_COLOR: Record<SessionStatusKey, ColorToken> = {
  permission: "statusWarning",
  error: "statusDanger",
  running: "accent",
  background: "accent",
  attention: "statusSuccess",
  idle: "foregroundMuted",
  closed: "foregroundMuted",
};

export function isOperatorAgent(agent: Pick<PluginAgentSnapshot, "metadata">): boolean {
  return agent.metadata["operator.role"] === "operator";
}

/** Blocked or failed agents the user can see, excluding the operator. */
export function needsAttention(agent: PluginAgentSnapshot): boolean {
  if (agent.background || isOperatorAgent(agent)) return false;
  const key = classifySession(agent);
  return key === "permission" || key === "error";
}

export type OperatorPhase = keyof typeof strings.phase;

export function operatorPhase(status: OperatorStatus | null): OperatorPhase {
  if (!status) return "none";
  if (status.pauseReasons.length > 0) return "paused";
  if (status.recoveryWaiting) return "recovering";
  if (status.operator.status === "creating") return "creating";
  if (status.operator.status !== "active") return "none";
  // An outbox that covers no seq (a briefing with nothing new) is still being reported.
  if (status.hasOutbox || status.operator.runtime === "running") return "reporting";
  return "idle";
}

export const PHASE_COLOR: Record<OperatorPhase, ColorToken> = {
  none: "foregroundMuted",
  creating: "accent",
  idle: "statusSuccess",
  reporting: "accent",
  paused: "statusWarning",
  recovering: "statusWarning",
};
