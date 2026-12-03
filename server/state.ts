import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  ActionViewSchema,
  BatchViewSchema,
  CountSchema,
  IsoTimeSchema,
  PauseReasonSchema,
  SeqBoundSchema,
  SeqSchema,
  seqRangeIsValid,
  type BatchView,
  type PauseReason,
} from "../shared/events";

export const OPERATOR_HOME = join(homedir(), ".paseo-operator");
export const STATE_DIR = join(OPERATOR_HOME, "state");
export const WORKSPACE_DIR = join(OPERATOR_HOME, "workspace");
const STATE_FILE = join(STATE_DIR, "state.json");
/**
 * Raised on every change to what state.json may contain (a field added, removed, or given a
 * different meaning or range). An older version is not migrated: it is named as an older format,
 * copied aside, and the plugin starts a new record (see `load`).
 * 3: a digest or batch that covered no seq stores `fromSeq`/`toSeq` as null.
 */
const STATE_VERSION = 3;

/** The create request stored before `agents.create`, replayed unchanged after a restart. */
const OperatorCreateRequestSchema = z.object({
  /** The one workspace for the operator directory; reused instead of a new workspace per start. */
  workspaceId: z.string().nullable(),
  agentId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  cwd: z.string(),
  title: z.string(),
  labels: z.record(z.string(), z.string()),
  metadata: z.record(z.string(), z.string()),
  config: z.object({
    provider: z.string(),
    modeId: z.string(),
    systemPrompt: z.string(),
    options: z.object({
      allowedTools: z.array(z.string()),
      disallowedTools: z.array(z.string()),
      extraArgs: z.record(z.string(), z.string().nullable()),
    }),
  }),
});
export type OperatorCreateRequest = z.output<typeof OperatorCreateRequestSchema>;

const OperatorRecordSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  status: z.enum(["creating", "active", "retired"]),
  request: OperatorCreateRequestSchema,
  createdAt: IsoTimeSchema,
  retiredAt: IsoTimeSchema.nullable(),
  note: z.string().nullable(),
  /** Last failure of a `creating` request, shown on the screen until it succeeds. */
  lastError: z.string().nullable().default(null),
});
export type OperatorRecord = z.output<typeof OperatorRecordSchema>;

const ActionRecordSchema = ActionViewSchema.extend({
  /** The card in the operator timeline shows the stored state. */
  cardSynced: z.boolean(),
});
export type ActionRecord = z.output<typeof ActionRecordSchema>;

const OutboxRecordSchema = z.object({
  messageId: z.string().min(1),
  agentId: z.string().min(1),
  text: z.string(),
  /** Null for both when the digest covered no seq (nothing new since the cursor). */
  fromSeq: SeqSchema.nullable(),
  toSeq: SeqSchema.nullable(),
  eventCount: CountSchema,
  kind: BatchViewSchema.shape.kind,
  attempts: CountSchema,
  lastAttemptAt: IsoTimeSchema.nullable(),
  createdAt: IsoTimeSchema,
  state: z.literal("prepared"),
}).refine(seqRangeIsValid, "outbox seq range is inconsistent");
export type OutboxRecord = z.output<typeof OutboxRecordSchema>;

const BatchRecordSchema = BatchViewSchema.omit({ unresolved: true })
  .extend({ acknowledged: z.boolean() })
  .refine(seqRangeIsValid, "batch seq range is inconsistent");
export type BatchRecord = z.output<typeof BatchRecordSchema>;

const FingerprintRecordSchema = z.object({ hash: z.string().min(1), summary: z.array(z.string()), at: IsoTimeSchema });
export type FingerprintRecord = z.output<typeof FingerprintRecordSchema>;

/**
 * One loss of feed events. `firstAt`–`lastAt` is when the lost events happened, as far as known
 * (both equal for a loss seen at one moment). `reason`: refused because the feed could not take
 * events, written to memory only and never to the file, or a line in the file that could not be
 * read.
 */
const FeedLossEntrySchema = z.object({
  version: SeqSchema,
  /** `unreadable` counts lines removed from the file, not events. */
  reason: z.enum(["refused", "unwritten", "unreadable"]),
  count: SeqSchema,
  firstAt: IsoTimeSchema,
  lastAt: IsoTimeSchema,
});
export type FeedLossEntry = z.output<typeof FeedLossEntrySchema>;
const FeedLossSchema = z.object({
  version: SeqBoundSchema,
  entries: z.array(FeedLossEntrySchema),
});
export type FeedLossRecord = z.output<typeof FeedLossSchema>;

/**
 * Events whose line did not reach the file and is not repaired yet. Only a successful full
 * rewrite clears them, and it clears all of them at once, so they are described by their count
 * and seq bounds. At the next start they are lost exactly when no readable line has a seq at or
 * above `firstSeq` (any such line came from a rewrite that repaired them).
 */
export const UnconfirmedSchema = z
  .object({
    count: SeqSchema,
    firstSeq: SeqSchema,
    lastSeq: SeqSchema,
    firstAt: IsoTimeSchema,
    lastAt: IsoTimeSchema,
  })
  .refine((u) => u.firstSeq <= u.lastSeq && u.count <= u.lastSeq - u.firstSeq + 1, "unconfirmed bounds are inconsistent");
export type Unconfirmed = z.output<typeof UnconfirmedSchema>;

const PersistedStateSchema = z.object({
  version: z.literal(STATE_VERSION),
  operator: OperatorRecordSchema.nullable(),
  retiredIds: z.array(z.string()),
  acknowledgedFingerprint: FingerprintRecordSchema.nullable(),
  pauseReasons: z.array(PauseReasonSchema),
  reportedThroughSeq: SeqBoundSchema,
  lastPeriodicAt: IsoTimeSchema.nullable(),
  lastDispatchAt: IsoTimeSchema.nullable(),
  manualBriefAt: IsoTimeSchema.nullable(),
  actions: z.array(ActionRecordSchema),
  outbox: OutboxRecordSchema.nullable(),
  batches: z.array(BatchRecordSchema),
  droppedUnresolved: z.object({
    count: CountSchema,
    fromSeq: SeqSchema.nullable(),
    toSeq: SeqSchema.nullable(),
    version: SeqBoundSchema,
  }),
  /** Operator ID whose session was opened without the dedicated server. */
  awaitingReattachFor: z.string().nullable(),
  /** Where an unreadable state.json was copied, until the user confirms starting over. */
  corruptBackup: z.string().nullable().default(null),
  /**
   * Feed events up to this seq existed before the record was lost: whether they were reported
   * is unknown, and they are never reported again.
   */
  unknownThroughSeq: SeqBoundSchema.nullable().default(null),
  /** The boundary could not be set because the feed was unreadable; set once it can be read. */
  unknownBoundaryPending: z.boolean().default(false),
  /**
   * The highest seq the feed may hand out. Raised in blocks and written before any seq above the
   * old value is used, so every seq ever handed out is at most this value, also when its line
   * never reached the file. The next start begins above it: no seq is handed out twice.
   */
  seqReservedThrough: SeqBoundSchema.default(0),
  /**
   * Feed events that were lost; kept until the user confirms. The confirmation removes only the
   * entries up to the version the screen showed.
   */
  feedLoss: FeedLossSchema.default({ version: 0, entries: [] }),
  /** Lines that failed to reach the file and are not repaired yet. Compared with the file at the next start. */
  feedUnconfirmed: UnconfirmedSchema.nullable().default(null),
  /**
   * Unreadable feed lines were counted and the cleanup of the file has not been confirmed. Until
   * then no seq is handed out, so unreadable lines a later start finds are the same ones.
   */
  feedRepairPending: z.boolean().default(false),
});
export type PersistedState = z.output<typeof PersistedStateSchema>;

function initialState(): PersistedState {
  return {
    version: STATE_VERSION,
    operator: null,
    retiredIds: [],
    acknowledgedFingerprint: null,
    pauseReasons: [],
    reportedThroughSeq: 0,
    lastPeriodicAt: null,
    lastDispatchAt: null,
    manualBriefAt: null,
    actions: [],
    outbox: null,
    batches: [],
    droppedUnresolved: { count: 0, fromSeq: null, toSeq: null, version: 0 },
    awaitingReattachFor: null,
    corruptBackup: null,
    unknownThroughSeq: null,
    unknownBoundaryPending: false,
    seqReservedThrough: 0,
    feedLoss: { version: 0, entries: [] },
    feedUnconfirmed: null,
    feedRepairPending: false,
  };
}

export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export function writePrivateFileAtomicSync(path: string, contents: string): void {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, contents, { mode: 0o600 });
  renameSync(temp, path);
}

export async function writePrivateFileAtomic(path: string, contents: string): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, contents, { mode: 0o600 });
  await rename(temp, path);
}

export function batchIsUnresolved(batch: BatchRecord): boolean {
  if (batch.acknowledged) return false;
  if (batch.state === "unknown" || batch.state === "conflict") return true;
  if (batch.state === "accepted") return batch.turn !== "completed";
  return false;
}

export function toBatchView(batch: BatchRecord): BatchView {
  const { acknowledged: _acknowledged, ...rest } = batch;
  return { ...rest, unresolved: batchIsUnresolved(batch) };
}

function corruptReason(detail: string): PauseReason {
  return { code: "state_corrupt", detail, at: new Date().toISOString() };
}

/**
 * `state.json` is the record of truth. Every change goes through one queue: a mutation sees
 * the result of every earlier one, and the file is written before the change is visible.
 *
 * Only a missing file is a new installation. A file that fails JSON or schema validation is
 * moved aside and never overwritten, and the plugin starts blocked (pause reason
 * `state_corrupt`) until the user confirms starting over.
 */
export class StateStore {
  private current: PersistedState;
  private queue: Promise<unknown> = Promise.resolve();
  /** Set by the first `mutate`; `commitSync` is only for the start before it. */
  private queued = false;
  /** Set when an unreadable file could not be moved aside: nothing may be written. */
  private readonly readOnlyReason: string | null;

  constructor(private readonly log: (message: string) => void) {
    ensurePrivateDir(OPERATOR_HOME);
    ensurePrivateDir(STATE_DIR);
    const loaded = this.load();
    this.current = loaded.state;
    this.readOnlyReason = loaded.readOnlyReason;
  }

  private load(): { state: PersistedState; readOnlyReason: string | null } {
    let raw: string;
    try {
      raw = readFileSync(STATE_FILE, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return { state: initialState(), readOnlyReason: null };
      const message = `state.json을 읽지 못해 쓰기를 멈췄습니다 (${(error as { code?: string }).code ?? String(error)})`;
      this.log(message);
      const state = initialState();
      state.pauseReasons = [corruptReason(message)];
      return { state, readOnlyReason: message };
    }
    let problem: string;
    let older = false;
    try {
      const json = JSON.parse(raw) as { version?: unknown };
      // A format from an earlier development round is not migrated; it is named as such.
      if (typeof json?.version === "number" && json.version < STATE_VERSION) {
        older = true;
        throw new Error(`version ${json.version}`);
      }
      const parsed = PersistedStateSchema.safeParse(json);
      if (parsed.success) return { state: parsed.data, readOnlyReason: null };
      problem = `형식 오류: ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".")} ${issue.message}`)
        .join("; ")}`;
    } catch (error) {
      problem = older ? `지원하지 않는 예전 형식(${(error as Error).message})` : `JSON 오류: ${String(error)}`;
    }
    const backup = `${STATE_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const state = initialState();
    try {
      // Copied, not moved: state.json is replaced only by the atomic rename below, so there is
      // no moment without it. An interruption before the rename leaves the damaged file, which
      // is copied again on the next start.
      copyFileSync(STATE_FILE, backup);
    } catch (error) {
      const message = `state.json이 손상됐고(${problem}) 보존 사본을 만들지 못해 쓰기를 멈췄습니다: ${String(error)}`;
      this.log(message);
      state.pauseReasons = [corruptReason(message)];
      return { state, readOnlyReason: message };
    }
    state.corruptBackup = backup;
    state.pauseReasons = [
      corruptReason(
        older
          ? `state.json이 예전 형식이라 읽지 않고 ${backup}에 사본을 두었습니다 (${problem}). 새 기록으로 시작했습니다.`
          : `state.json이 손상되어 ${backup}에 사본을 두었습니다 (${problem}). 새 기록으로 시작했습니다.`,
      ),
    ];
    try {
      writePrivateFileAtomicSync(STATE_FILE, JSON.stringify(state, null, 1));
    } catch (error) {
      const message = `state.json이 손상됐고(${problem}) 새 기록을 쓰지 못해 쓰기를 멈췄습니다: ${String(error)}`;
      this.log(message);
      state.pauseReasons = [corruptReason(message)];
      return { state, readOnlyReason: message };
    }
    this.log(`state.json was unreadable (${problem}); copy kept at ${backup}`);
    return { state, readOnlyReason: null };
  }

  /** Nothing can be written: an unreadable state.json could not be preserved or replaced. */
  readOnly(): string | null {
    return this.readOnlyReason;
  }

  get(): Readonly<PersistedState> {
    return this.current;
  }

  /**
   * A synchronous write for the start, before anything else is queued: what a start must settle
   * before the first event (the seq reservation, losses found in the files) is on disk before any
   * event arrives. Throws if anything was already queued, the store is read-only, or the write fails.
   */
  commitSync(change: (draft: PersistedState) => void): void {
    if (this.queued) throw new Error("commitSync after a queued write");
    if (this.readOnlyReason) throw new Error(this.readOnlyReason);
    const draft = structuredClone(this.current);
    change(draft);
    writePrivateFileAtomicSync(STATE_FILE, JSON.stringify(draft, null, 1));
    this.current = draft;
  }

  /** Runs `change` on a copy of the latest state, writes it, then publishes it. */
  mutate<T>(change: (draft: PersistedState) => T | Promise<T>): Promise<T> {
    this.queued = true;
    const run = async () => {
      if (this.readOnlyReason) throw new Error(this.readOnlyReason);
      const draft = structuredClone(this.current);
      const result = await change(draft);
      await writePrivateFileAtomic(STATE_FILE, JSON.stringify(draft, null, 1));
      this.current = draft;
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Resolves once every queued write has finished. */
  idle(): Promise<void> {
    return this.queue.then(() => undefined);
  }
}
