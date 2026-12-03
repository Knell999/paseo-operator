import { appendFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_SEQ, OperatorEventSchema, type OperatorEvent } from "../shared/events";
import { STATE_DIR, writePrivateFileAtomic, writePrivateFileAtomicSync, type Unconfirmed } from "./state";

export const FEED_FILE = join(STATE_DIR, "feed.jsonl");
const TRIM_AT_LINES = 2000;
const KEEP_RECENT = 500;
const KEEP_UNREPORTED = 500;

export type NewEvent = Omit<OperatorEvent, "seq" | "at"> & { at?: string };

/** What the start found in the file, for the loss count and the seq base. */
export interface FeedInspection {
  /** Highest seq among the readable lines (0 if none). */
  readableMax: number;
  /** The file had at least one line, readable or not. */
  hadLines: boolean;
  /** Lines that could not be read; counted as lines, without guessing which events they were. */
  badLines: number;
  /** When the events of the bad lines happened, as far as the readable lines around them tell. */
  badFirstAt: string | null;
  badLastAt: string | null;
  /** Bad lines, or a last line without its newline: the file must be rewritten before appending. */
  needsRepair: boolean;
}

export type FeedLoss = { kind: "refused"; at: string } | { kind: "unconfirmed"; value: Unconfirmed | null };

function serialize(event: OperatorEvent): string {
  return JSON.stringify(event);
}

/**
 * Display log of events. Reporting state lives in `state.json`; this file only carries the
 * events. One queue runs every file operation in order.
 *
 * - Load: unreadable lines are skipped and reported by `inspect()`. Before any seq is handed
 *   out, the ledger counts them and calls `repair()`, which rewrites the file with the readable
 *   lines only (each ending in a newline), so a new line never joins a broken one. If the file
 *   cannot be read, or the repair fails, the feed is blocked: no seq, nothing recorded, until a
 *   restart.
 * - Seqs: handed out only up to the limit the ledger reserved in `state.json` (`setLimit`). With
 *   no room left, an event is refused and counted, never given a seq that could repeat.
 * - Writes: an event is in memory and announced at once; its line follows. A seq whose line did
 *   not reach the file (its append, or the repair rewrite in its place, failed) is kept as
 *   unconfirmed, and a file that no longer matches memory (a failed `updateEvent` or trim) is
 *   marked stale. Either makes the next write a full rewrite; only a successful full rewrite
 *   clears them, all at once. The unconfirmed summary goes to the ledger whenever it changes.
 */
export class FeedStore {
  private events: OperatorEvent[] = [];
  private lastSeq = 0;
  private limit = 0;
  /** Highest seq already in the file through a full rewrite; later appends of lower seqs skip. */
  private rewrittenThroughSeq = 0;
  private unconfirmed: Unconfirmed | null = null;
  private stale = false;
  private chain: Promise<void> = Promise.resolve();
  private trimQueued = false;
  private lastWriteError: string | null = null;
  private blocked: string | null;
  private readonly inspection: FeedInspection = {
    readableMax: 0,
    hadLines: false,
    badLines: 0,
    badFirstAt: null,
    badLastAt: null,
    needsRepair: false,
  };
  private readonly listeners = new Set<(event: OperatorEvent) => void>();

  constructor(
    private readonly log: (message: string) => void,
    private readonly onWriteStateChange: () => void,
    private readonly onLoss: (loss: FeedLoss) => void,
    private readonly onIssued: () => void,
    private readonly file: string = FEED_FILE,
  ) {
    this.blocked = this.load();
    this.lastSeq = this.inspection.readableMax;
    this.rewrittenThroughSeq = this.inspection.readableMax;
  }

  /** Returns why the feed is blocked, or null. */
  private load(): string | null {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return null;
      const message = `피드 파일을 읽지 못해 기록을 멈췄습니다 (${(error as { code?: string }).code ?? String(error)})`;
      this.log(message);
      return message;
    }
    const lines = raw.split("\n");
    const endsClean = raw.length === 0 || raw.endsWith("\n");
    const info = this.inspection;
    // The lost events happened somewhere among the readable lines next to the bad ones: the
    // period runs from the earliest to the latest of those neighbours, never backwards.
    const neighbours: string[] = [];
    let badPending = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      info.hadLines = true;
      let event: OperatorEvent;
      try {
        event = OperatorEventSchema.parse(JSON.parse(line));
      } catch {
        info.badLines += 1;
        if (this.events.length > 0) neighbours.push(this.events[this.events.length - 1].at);
        badPending = true;
        continue;
      }
      if (badPending) neighbours.push(event.at);
      badPending = false;
      this.events.push(event);
      info.readableMax = Math.max(info.readableMax, event.seq);
    }
    neighbours.sort();
    info.badFirstAt = neighbours[0] ?? null;
    // Bad lines at the end have no later neighbour: the end of the period is not known.
    info.badLastAt = badPending ? null : (neighbours[neighbours.length - 1] ?? null);
    info.needsRepair = info.badLines > 0 || !endsClean;
    return null;
  }

  /**
   * Rewrites the file with the readable lines only. Called by the ledger after it saved the count
   * of bad lines and before any seq is handed out. On failure the feed is blocked.
   */
  repair(): boolean {
    try {
      writePrivateFileAtomicSync(this.file, this.events.map((event) => `${serialize(event)}\n`).join(""));
    } catch (error) {
      this.blocked = `피드 파일의 손상된 줄을 정리하지 못해 기록을 멈췄습니다 (${String(error)})`;
      this.log(this.blocked);
      this.onWriteStateChange();
      return false;
    }
    if (this.inspection.badLines > 0) this.log(`Removed ${this.inspection.badLines} unreadable feed line(s)`);
    return true;
  }

  /** What the load found; read by the ledger before the first seq is handed out. */
  inspect(): FeedInspection {
    return this.inspection;
  }

  /** Seqs above `base` up to `limit` may be handed out. Both only move up. */
  setLimit(base: number, limit: number): void {
    this.lastSeq = Math.max(this.lastSeq, base);
    this.limit = Math.min(Math.max(this.limit, limit), MAX_SEQ);
  }

  /** How many seqs can still be handed out before a new reservation. */
  room(): number {
    return this.limit - this.lastSeq;
  }

  all(): readonly OperatorEvent[] {
    return this.events;
  }

  recent(limit: number): OperatorEvent[] {
    return this.events.slice(-limit);
  }

  /** The highest seq handed out or found in the file. */
  maxSeq(): number {
    return this.lastSeq;
  }

  /** Why nothing is recorded, or the last failed write that has not been repaired. */
  writeError(): string | null {
    return this.blocked ?? this.lastWriteError;
  }

  /** The file could not be read or cleaned at start: nothing is recorded until a restart. */
  unreadable(): boolean {
    return this.blocked !== null;
  }

  onEvent(listener: (event: OperatorEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves once every queued file operation has finished. */
  idle(): Promise<void> {
    return this.chain;
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((error) => {
      this.lastWriteError = String(error);
      this.log(`feed write failed: ${this.lastWriteError}`);
      this.onWriteStateChange();
    });
  }

  /** Writes the whole file from memory; clears every unconfirmed seq it covers and the stale mark. */
  private async rewrite(events: readonly OperatorEvent[]): Promise<void> {
    await writePrivateFileAtomic(this.file, events.map((event) => `${serialize(event)}\n`).join(""));
    const through = events.length > 0 ? events[events.length - 1].seq : this.rewrittenThroughSeq;
    this.rewrittenThroughSeq = Math.max(this.rewrittenThroughSeq, through);
    this.stale = false;
    // Every unconfirmed seq was handed out before this write started, so it is at most `through`.
    if (this.unconfirmed && this.unconfirmed.lastSeq <= through) {
      this.unconfirmed = null;
      this.onLoss({ kind: "unconfirmed", value: null });
    }
    if (this.unconfirmed === null && this.lastWriteError !== null) {
      this.lastWriteError = null;
      this.onWriteStateChange();
    }
  }

  /**
   * Null when the event is refused: the feed is blocked, or no reserved seq is left. A refused
   * event is counted as lost, never given a seq that could be handed out again.
   */
  append(input: NewEvent): OperatorEvent | null {
    const at = input.at ?? new Date().toISOString();
    if (this.blocked || this.lastSeq >= this.limit) {
      this.onLoss({ kind: "refused", at });
      this.onWriteStateChange();
      this.onIssued();
      return null;
    }
    const event: OperatorEvent = { ...input, seq: ++this.lastSeq, at };
    this.events.push(event);
    this.enqueue(async () => {
      // A rewrite queued earlier already wrote this event.
      if (event.seq <= this.rewrittenThroughSeq) return;
      try {
        if (this.unconfirmed || this.stale) await this.rewrite([...this.events]);
        else await appendFile(this.file, `${serialize(event)}\n`, { mode: 0o600 });
      } catch (error) {
        // Whichever write failed, this event's line is not confirmed in the file.
        const u = this.unconfirmed;
        this.unconfirmed = u
          ? { count: u.count + 1, firstSeq: u.firstSeq, lastSeq: event.seq, firstAt: u.firstAt, lastAt: event.at }
          : { count: 1, firstSeq: event.seq, lastSeq: event.seq, firstAt: event.at, lastAt: event.at };
        this.onLoss({ kind: "unconfirmed", value: this.unconfirmed });
        throw error;
      }
    });
    for (const listener of this.listeners) listener(event);
    this.onIssued();
    return event;
  }

  /**
   * Changes an event already recorded and announces it again under the same seq. Runs on the file
   * queue, so it applies to the memory a trim leaves behind; the announcement carries the row as
   * finally stored. If the rewrite fails, the file keeps the old row and is marked stale.
   */
  updateEvent(seq: number, change: (event: OperatorEvent) => OperatorEvent): void {
    if (this.blocked) return;
    this.enqueue(async () => {
      const index = this.events.findIndex((event) => event.seq === seq);
      if (index < 0) return;
      const updated = change(this.events[index]);
      this.events[index] = updated;
      for (const listener of this.listeners) listener(updated);
      try {
        await this.rewrite([...this.events]);
      } catch (error) {
        this.stale = true;
        throw error;
      }
    });
  }

  /**
   * Over 2,000 events: keep the latest 500 and up to 500 unreported events. Older unreported
   * events are dropped and replaced by one `omitted` event ("보고 생략"), which takes a reserved
   * seq; without room the trim waits. The kept events and the omitted event are written in one
   * rewrite; memory changes only after it succeeded.
   */
  requestTrim(isUnreported: (event: OperatorEvent) => boolean, isProtected: (event: OperatorEvent) => boolean): void {
    if (this.events.length <= TRIM_AT_LINES || this.trimQueued || this.blocked) return;
    this.trimQueued = true;
    this.enqueue(async () => {
      this.trimQueued = false;
      if (this.events.length <= TRIM_AT_LINES) return;
      const snapshot = [...this.events];
      const snapshotMax = snapshot[snapshot.length - 1].seq;
      // Events in the current outbox always stay; the 500 limit applies to the other unreported ones.
      const recent = new Set(snapshot.slice(-KEEP_RECENT).map((event) => event.seq));
      for (const event of snapshot) if (isProtected(event)) recent.add(event.seq);
      const unreported = snapshot.filter((event) => !recent.has(event.seq) && isUnreported(event));
      const keptUnreported = new Set(unreported.slice(-KEEP_UNREPORTED).map((event) => event.seq));
      const dropped = unreported.filter((event) => !keptUnreported.has(event.seq));
      const kept = snapshot.filter((event) => recent.has(event.seq) || keptUnreported.has(event.seq));
      let omitted: OperatorEvent | null = null;
      if (dropped.length > 0) {
        if (this.lastSeq >= this.limit) return;
        omitted = {
          seq: ++this.lastSeq,
          at: new Date().toISOString(),
          kind: "omitted",
          agentId: null,
          agentTitle: null,
          workspaceId: null,
          provider: null,
          turnId: null,
          text: null,
          permission: null,
          digest: "none",
          directiveActionIds: [],
          omitted: { count: dropped.length, fromSeq: dropped[0].seq, toSeq: dropped[dropped.length - 1].seq },
        };
        this.onIssued();
      }
      try {
        // Lines of events appended while the rewrite runs are queued after it and still append.
        await this.rewrite(omitted ? [...kept, omitted] : kept);
      } catch (error) {
        // Memory is unchanged; the next write rewrites the whole file from it.
        this.stale = true;
        throw error;
      }
      const later = this.events.filter((event) => event.seq > snapshotMax);
      this.events = [...kept, ...(omitted ? [omitted] : []), ...later].sort((a, b) => a.seq - b.seq);
      if (omitted) for (const listener of this.listeners) listener(omitted);
    });
  }
}
