import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The highest seq the feed ever hands out: far below `Number.MAX_SAFE_INTEGER`, so a reservation
 * block or the margin above it is still an exact integer. Anything above it is not a valid record.
 */
export const MAX_SEQ = 2 ** 40;
export const SeqSchema = z.number().int().positive().max(MAX_SEQ);
/** A seq bound where 0 means "none yet". */
export const SeqBoundSchema = z.number().int().nonnegative().max(MAX_SEQ);
export const CountSchema = z.number().int().nonnegative().max(MAX_SEQ);
/** Every time the plugin stores comes from `toISOString()`; anything else is not a valid record. */
export const IsoTimeSchema = z.iso.datetime({ offset: true });

export const DigestClassSchema = z.enum(["urgent", "batch", "none"]);
export type DigestClass = z.output<typeof DigestClassSchema>;

export const PermissionKindSchema = z.enum(["tool", "plan", "question", "mode", "other"]);

export const FeedPermissionSchema = z.object({
  requestId: z.string(),
  kind: PermissionKindSchema,
  name: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  command: z.string().nullable(),
  resolution: z.enum(["allow", "deny"]).nullable(),
});

/** One line of the feed. `seq` grows by one per event and never repeats. */
export const OperatorEventSchema = z.object({
  seq: SeqSchema,
  at: IsoTimeSchema,
  kind: z.enum([
    "turn_completed",
    "turn_failed",
    "turn_canceled",
    "permission_requested",
    "permission_resolved",
    "agent_created",
    "agent_archived",
    "omitted",
  ]),
  agentId: z.string().nullable(),
  agentTitle: z.string().nullable(),
  workspaceId: z.string().nullable(),
  provider: z.string().nullable(),
  turnId: z.string().nullable(),
  /** Reply excerpt, error message, or cancel reason. */
  text: z.string().nullable(),
  permission: FeedPermissionSchema.nullable(),
  digest: DigestClassSchema,
  /** Actions whose message is among the user input rows of this turn. */
  directiveActionIds: z.array(z.string()),
  /** For `omitted`: unreported events dropped when the feed was trimmed. */
  omitted: z
    .object({ count: CountSchema, fromSeq: SeqSchema, toSeq: SeqSchema })
    .refine((o) => o.fromSeq <= o.toSeq, "omitted range runs backwards")
    .nullable(),
});
export type OperatorEvent = z.output<typeof OperatorEventSchema>;

export const ActionKindSchema = z.enum([
  "send_prompt",
  "create_agent",
  "permission_response",
  "archive_agent",
]);
export type ActionKind = z.output<typeof ActionKindSchema>;

export const ActionStatusSchema = z.enum([
  "pending",
  "executing",
  "executed",
  "failed",
  "unknown",
  "rejected",
  "expired",
]);
export type ActionStatus = z.output<typeof ActionStatusSchema>;

export const ActionViewSchema = z.object({
  id: z.string().min(1),
  kind: ActionKindSchema,
  status: ActionStatusSchema,
  operatorId: z.string().min(1),
  createdAt: IsoTimeSchema,
  expiresAt: IsoTimeSchema,
  resolvedAt: IsoTimeSchema.nullable(),
  target: z.object({
    agentId: z.string().nullable(),
    agentTitle: z.string().nullable(),
    workspaceId: z.string().nullable(),
    workspaceName: z.string().nullable(),
  }),
  params: z.object({
    prompt: z.string().nullable(),
    behavior: z.enum(["queue", "steer", "interrupt"]).nullable(),
    provider: z.string().nullable(),
    title: z.string().nullable(),
    requestId: z.string().nullable(),
    decision: z.enum(["allow", "deny"]).nullable(),
    toolName: z.string().nullable(),
    requestTitle: z.string().nullable(),
    requestDescription: z.string().nullable(),
    command: z.string().nullable(),
  }),
  result: z
    .object({
      message: z.string(),
      createdAgentId: z.string().nullable(),
      firstPromptFailed: z.boolean(),
    })
    .nullable(),
  /** Whether a finished turn of the target was found carrying this action's message. */
  link: z.enum(["linked", "unconfirmed"]).nullable(),
});
export type ActionView = z.output<typeof ActionViewSchema>;

/** A batch's seqs; null for both when it covered no seq at all (a briefing with nothing new). */
export function seqRangeIsValid(range: { fromSeq: number | null; toSeq: number | null }): boolean {
  if (range.fromSeq === null || range.toSeq === null) return range.fromSeq === range.toSeq;
  return range.fromSeq <= range.toSeq;
}

export const BatchViewSchema = z.object({
  messageId: z.string().min(1),
  agentId: z.string().min(1),
  fromSeq: SeqSchema.nullable(),
  toSeq: SeqSchema.nullable(),
  eventCount: CountSchema,
  kind: z.enum(["digest", "periodic", "manual"]),
  state: z.enum(["accepted", "rejected", "unknown", "conflict"]),
  /** Outcome of the operator turn whose input carried this digest. null while not seen. */
  turn: z.enum(["completed", "failed", "canceled"]).nullable(),
  closedAt: IsoTimeSchema,
  unresolved: z.boolean(),
});
export type BatchView = z.output<typeof BatchViewSchema>;

export const PauseReasonSchema = z.object({
  code: z.enum([
    "fingerprint_unacknowledged",
    "fingerprint_mismatch",
    "fingerprint_unreadable",
    "catalog_changed",
    "options_mismatch",
    "state_corrupt",
  ]),
  detail: z.string(),
  at: IsoTimeSchema,
});
export type PauseReason = z.output<typeof PauseReasonSchema>;

export const OperatorStatusSchema = z.object({
  operator: z.object({
    id: z.string().nullable(),
    status: z.enum(["none", "creating", "active", "retired"]),
    /** Why the last operator was retired without a user archive, shown once. */
    note: z.string().nullable(),
    /** Last failure of a `creating` request; "오퍼레이터 시작" retries it with the same key. */
    lastError: z.string().nullable(),
    runtime: z.enum(["idle", "running", "closed", "error", "initializing", "unknown"]),
  }),
  pauseReasons: z.array(PauseReasonSchema),
  awaitingReattach: z.boolean(),
  recoveryWaiting: z.boolean(),
  lastDispatchAt: z.string().nullable(),
  reportedThroughSeq: z.number().int(),
  /** A digest is being sent or waits for a retry, also one that covers no seq. */
  hasOutbox: z.boolean(),
  /** The last seq the outbox covers; only for telling whether an event is in it. */
  inFlightThroughSeq: z.number().int().nullable(),
  pendingReportCount: z.number().int(),
  droppedUnresolved: z.object({
    count: z.number().int(),
    fromSeq: z.number().int().nullable(),
    toSeq: z.number().int().nullable(),
    version: z.number().int(),
  }),
  fingerprintAcknowledgedAt: z.string().nullable(),
  backgroundAgentCount: z.number().int(),
  /** Problems of the plugin itself: start failure, MCP server, feed writes. */
  problems: z.array(z.string()),
  /** Nothing is being written: an unreadable state.json could not be preserved or replaced. */
  stateReadOnly: z.boolean(),
  /** Feed events up to this seq predate a lost record; their report status is unknown. */
  unknownThroughSeq: z.number().int().nullable(),
  /** Events the feed never recorded (`count`) and removed unreadable lines, kept until the user confirms. */
  feedLoss: z.object({
    count: z.number().int(),
    firstAt: z.string().nullable(),
    lastAt: z.string().nullable(),
    /** Sent back by the confirmation; only losses up to it are cleared. */
    version: z.number().int(),
    /** Lines found in the file that could not be read and were removed at start; counted apart from `count`. */
    unreadableLines: z.number().int(),
  }),
});
export type OperatorStatus = z.output<typeof OperatorStatusSchema>;

export const FeedMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    events: z.array(OperatorEventSchema),
    actions: z.array(ActionViewSchema),
    batches: z.array(BatchViewSchema),
    status: OperatorStatusSchema,
  }),
  z.object({ type: z.literal("event"), event: OperatorEventSchema }),
  z.object({ type: z.literal("status"), status: OperatorStatusSchema }),
  z.object({ type: z.literal("action"), action: ActionViewSchema }),
  z.object({ type: z.literal("batch"), batches: z.array(BatchViewSchema) }),
]);
export type FeedMessage = z.output<typeof FeedMessageSchema>;

/** The feed, pending proposals, batch history, and operator status. Starts with a snapshot. */
export const operatorFeed = defineSubscription({
  name: "operator.feed",
  input: z.object({}),
  event: FeedMessageSchema,
});

/** Timeline card data. The card reads its state from the feed when it is connected. */
export const ActionCardDataSchema = z.object({ action: ActionViewSchema });
export const ACTION_CARD_KIND = "operator-action";
export const ACTION_CARD_VERSION = 1;
