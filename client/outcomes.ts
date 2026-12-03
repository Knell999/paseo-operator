import type { ActionStatus, BatchView, OperatorStatus } from "../shared/events";
import { strings } from "./strings";

/**
 * What each button sends and what the user sees for each result, kept outside React so every
 * mapping can be checked without rendering.
 */
export type Outcome = { variant: "success" | "default" | "warning" | "error"; message: string };

export function ensureOutcome(result: { operatorId: string | null; status: "none" | "creating" | "active" | "retired"; error: string | null }): Outcome {
  if (result.error) return { variant: "error", message: result.error };
  if (result.status === "active") return { variant: "success", message: strings.toastEnsure };
  // A transient failure leaves the request `creating`; the screen shows its last error.
  if (result.status === "creating") return { variant: "warning", message: strings.toastEnsurePending };
  return { variant: "warning", message: strings.toastEnsureNone };
}

export function briefOutcome(result: { queued: boolean; reason: string | null }): Outcome {
  if (!result.queued) return { variant: "error", message: result.reason ?? strings.toastBriefRefused };
  return { variant: "default", message: result.reason ?? strings.toastBrief };
}

export function resetOutcome(result: { cleared: boolean; message: string }): Outcome {
  return { variant: result.cleared ? "success" : "warning", message: result.message };
}

export function environmentOutcome(result: { resumed: boolean; message: string }): Outcome {
  return { variant: result.resumed ? "success" : "warning", message: result.message };
}

export function batchesOutcome(result: { cleared: number }): Outcome {
  return { variant: "default", message: strings.toastBatchesCleared(result.cleared) };
}

export function feedLossOutcome(result: { cleared: boolean; newerRemain: boolean }): Outcome {
  if (result.newerRemain) return { variant: "warning", message: strings.toastFeedLossNewer };
  return { variant: "default", message: strings.toastFeedLossCleared };
}

export function actionOutcome(result: { status: ActionStatus; message: string }): Outcome {
  if (result.status === "failed" || result.status === "unknown") return { variant: "error", message: result.message };
  return { variant: result.status === "executed" ? "success" : "default", message: result.message };
}

/** The unresolved batches and the dropped-batch summary on screen now; later ones stay. */
export function batchAcknowledgeInput(
  unresolved: readonly BatchView[],
  dropped: OperatorStatus["droppedUnresolved"] | undefined,
): { messageIds: string[]; droppedVersion: number | null } {
  return {
    messageIds: unresolved.map((batch) => batch.messageId),
    droppedVersion: dropped && dropped.count > 0 ? dropped.version : null,
  };
}

/** The card's own proposal; the server checks everything else again. */
export function resolveInput(actionId: string, decision: "execute" | "reject"): { actionId: string; decision: "execute" | "reject" } {
  return { actionId, decision };
}

/** The loss notice on screen now; a loss recorded after it stays. */
export function feedLossAcknowledgeInput(status: OperatorStatus): { version: number } {
  return { version: status.feedLoss.version };
}

/** A toast the host can show; `show` takes the non-error variants. */
export type ToastLike = {
  show(message: string, options?: { variant?: "success" | "default" | "warning" }): void;
  error(message: string): void;
};

export function showOutcome(toast: ToastLike, outcome: Outcome): void {
  if (outcome.variant === "error") toast.error(outcome.message);
  else toast.show(outcome.message, { variant: outcome.variant });
}

/**
 * The Command Center "지금 브리핑 요청". The host shows an error the callback throws as a
 * toast and nothing on success, so a refusal is thrown and an accepted request opens the screen
 * where its progress is shown.
 */
export async function briefFromCommandCenter(
  call: (input: Record<string, never>) => Promise<{ queued: boolean; reason: string | null }>,
  openOperatorScreen: () => void,
) {
  const outcome = briefOutcome(await call({}));
  if (outcome.variant === "error") throw new Error(outcome.message);
  openOperatorScreen();
}
