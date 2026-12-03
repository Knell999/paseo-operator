import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ActionStatusSchema } from "./events";

/** Starts the operator if there is none. Concurrent calls share one creation. */
export const ensureOperatorRpc = defineRpc({
  name: "operator.ensure",
  input: z.object({}),
  output: z.object({
    operatorId: z.string().nullable(),
    status: z.enum(["none", "creating", "active", "retired"]),
    error: z.string().nullable(),
  }),
});

/** Queues a periodic-style briefing now; it is sent when the operator can take it. */
export const briefNowRpc = defineRpc({
  name: "operator.brief_now",
  input: z.object({}),
  output: z.object({ queued: z.boolean(), reason: z.string().nullable() }),
});

/** The only execution path for proposals. */
export const resolveActionRpc = defineRpc({
  name: "operator.resolve_action",
  input: z.object({
    actionId: z.string().min(1),
    decision: z.enum(["execute", "reject"]),
  }),
  output: z.object({
    status: ActionStatusSchema,
    message: z.string(),
  }),
});

/** "격리 재확인": stores the current environment fingerprint as checked by the user. */
export const acknowledgeEnvironmentRpc = defineRpc({
  name: "operator.acknowledge_environment",
  input: z.object({}),
  output: z.object({ resumed: z.boolean(), message: z.string() }),
});

/** Clears the unresolved batches the user saw, and the dropped-batch summary at that version. */
export const acknowledgeBatchesRpc = defineRpc({
  name: "operator.acknowledge_batches",
  input: z.object({
    messageIds: z.array(z.string()),
    droppedVersion: z.number().int().nullable(),
  }),
  output: z.object({ cleared: z.number().int() }),
});

/** Confirms starting over after an unreadable state.json was moved aside. */
export const acknowledgeStateResetRpc = defineRpc({
  name: "operator.acknowledge_state_reset",
  input: z.object({}),
  output: z.object({ cleared: z.boolean(), message: z.string() }),
});

/**
 * Confirms the notice of events the feed could not record, up to the version the screen showed;
 * a loss recorded after that stays.
 */
export const acknowledgeFeedLossRpc = defineRpc({
  name: "operator.acknowledge_feed_loss",
  input: z.object({ version: z.number().int().nonnegative() }),
  /** No counts: events and removed lines are separate facts and are not added together. */
  output: z.object({ cleared: z.boolean(), newerRemain: z.boolean() }),
});
