import { MAX_SEQ } from "../shared/events";
import type { FeedLoss, FeedStore } from "./feed";
import type { FeedLossEntry, FeedLossRecord, StateStore, Unconfirmed } from "./state";

/** Seqs reserved per write of `state.json`; a new block is reserved when half is used. */
export const SEQ_BLOCK = 1000;
const RETRY_MS = 30_000;

type NewEntry = Omit<FeedLossEntry, "version">;

function addEntries(record: FeedLossRecord, entries: readonly NewEntry[]): FeedLossRecord {
  let { version } = record;
  const added = entries.filter((entry) => entry.count > 0).map((entry) => ({ ...entry, version: ++version }));
  return { version, entries: [...record.entries, ...added] };
}

export interface FeedLossView {
  /** Events refused or never written. */
  count: number;
  firstAt: string | null;
  lastAt: string | null;
  version: number;
  /** Lines removed from the file because they could not be read (not events: a line is counted once). */
  unreadableLines: number;
}

/**
 * Owns what `state.json` keeps for the feed: the seq reservation and the losses.
 *
 * Start (`start`, synchronous, before the first seq). The feed hands out seqs and new digests go
 * out only after every step finished; a step that fails holds this worker: no seq, no new digest
 * (events are refused and counted), and the next start runs every step again.
 * 1. If the file has unreadable lines (or lacks its last newline), their count is written to
 *    `state.json` with a repair mark, then the file is rewritten without them. A mark left by an
 *    earlier start means those lines were already counted: no seq was handed out since, so any
 *    unreadable lines now are the same ones.
 * 2. One write counts the last worker's unconfirmed events the file does not hold, clears the
 *    mark, and reserves seqs above everything the last worker could have handed out. A
 *    `state.json` without a reservation next to a feed with lines was lost: the feed's last line
 *    becomes the "report status unknown" boundary and the plugin pauses as after a corrupt record.
 *
 * Later (`flush`): one write at a time carries refused events, the current unconfirmed summary,
 * and (only after a finished start) a new reservation block once fewer than half a block is left.
 * Seqs already reserved keep being handed out while a new reservation fails; only when they run
 * out are events refused. A failed write keeps everything in memory, shows a problem, and is
 * retried by the sweep after 30 seconds, never at once.
 */
export class FeedLedger {
  private feed: FeedStore | null = null;
  /** Every start step finished: seqs may be handed out and new reservations made. */
  private started = false;
  private refused: { count: number; firstAt: string; lastAt: string } | null = null;
  /** The latest unconfirmed summary not yet written; `value` null means none is left. */
  private unconfirmed: { value: Unconfirmed | null } | null = null;
  private writing = false;
  private again = false;
  private retryAt = 0;
  private problem: string | null = null;
  /** Why this worker holds the feed; stays until the next start. */
  private holdNote: string | null = null;

  constructor(
    private readonly store: StateStore,
    private readonly log: (message: string) => void,
    private readonly onChange: () => void,
  ) {}

  /** The start finished: new digests may go out. */
  ready(): boolean {
    return this.started;
  }

  private hold(note: string): void {
    this.holdNote = note;
    this.log(note);
    this.onChange();
  }

  /** Called once, right after the feed loaded and before any event. */
  start(feed: FeedStore): void {
    this.feed = feed;
    const state = this.store.get();
    if (feed.unreadable()) {
      // Nothing is compared or counted: the next start that can read the feed does it once.
      this.hold("피드 파일을 읽지 못해 이번 실행에서는 피드 기록과 새 보고를 보류합니다. 파일을 고친 뒤 플러그인을 다시 시작해 주세요.");
      return;
    }
    const found = feed.inspect();
    const now = new Date().toISOString();
    const failed = (error: unknown) =>
      this.hold(
        `state.json에 쓰지 못해 이번 실행에서는 피드 기록과 새 보고를 보류합니다. 원인을 고친 뒤 플러그인을 다시 시작해 주세요: ${error instanceof Error ? error.message : String(error)}`,
      );
    if (found.needsRepair) {
      const lines = state.feedRepairPending ? 0 : found.badLines;
      try {
        this.store.commitSync((draft) => {
          draft.feedLoss = addEntries(draft.feedLoss, [
            {
              reason: "unreadable",
              count: lines,
              // Only the side that is known; never a range that runs backwards.
              firstAt: found.badFirstAt ?? found.badLastAt ?? now,
              lastAt: found.badLastAt ?? now,
            },
          ]);
          draft.feedRepairPending = true;
        });
      } catch (error) {
        failed(error);
        return;
      }
      if (!feed.repair()) {
        this.hold("피드 파일의 손상된 줄을 정리하지 못해 이번 실행에서는 피드 기록과 새 보고를 보류합니다. 다음 시작에서 다시 정리합니다.");
        return;
      }
    }
    // After a failed write only full rewrites add lines, and a successful one repairs every
    // unconfirmed event. So a readable line above `firstSeq` means all were repaired. Only the
    // first one can be in the file without that: its own append may have written the whole line
    // before failing. Otherwise every unconfirmed event is lost.
    const prior = state.feedUnconfirmed;
    let unwritten = 0;
    if (prior) {
      const seqs = feed.all().map((event) => event.seq);
      if (!seqs.some((seq) => seq > prior.firstSeq)) {
        unwritten = seqs.includes(prior.firstSeq) ? prior.count - 1 : prior.count;
      }
    }
    const reserved = state.seqReservedThrough;
    const corrupt = state.pauseReasons.some((reason) => reason.code === "state_corrupt");
    const recordLost = reserved === 0 && found.hadLines;
    // Without the last reservation, two blocks above the file stand in for it.
    const base = Math.max(reserved, found.readableMax + (recordLost ? 2 * SEQ_BLOCK : 0), prior?.lastSeq ?? 0);
    const limit = base + SEQ_BLOCK;
    if (limit > MAX_SEQ) {
      this.hold(`피드 순번이 상한(${MAX_SEQ})에 닿아 이번 실행에서는 피드 기록과 새 보고를 보류합니다.`);
      return;
    }
    try {
      this.store.commitSync((draft) => {
        if (prior) {
          draft.feedLoss = addEntries(draft.feedLoss, [
            { reason: "unwritten", count: unwritten, firstAt: prior.firstAt, lastAt: prior.lastAt },
          ]);
        }
        draft.feedUnconfirmed = null;
        draft.feedRepairPending = false;
        if (recordLost && !corrupt) {
          // The events in the feed predate the lost record: their report status is unknown and
          // they are not reported again. The user confirms starting over, as after a corrupt record.
          draft.unknownThroughSeq = found.readableMax;
          draft.pauseReasons.push({
            code: "state_corrupt",
            detail: `state.json이 없는데 피드에는 이전 기록이 남아 있습니다(지워졌거나 옮겨진 것으로 봅니다). seq ${found.readableMax}까지의 이벤트는 보고 상태 불명으로 두고 다시 보고하지 않습니다.`,
            at: now,
          });
        }
        draft.seqReservedThrough = Math.max(draft.seqReservedThrough, limit);
      });
    } catch (error) {
      failed(error);
      return;
    }
    feed.setLimit(base, limit);
    this.started = true;
  }

  /** From the feed: a refused event, or the unconfirmed seqs as they are now. */
  onLoss(loss: FeedLoss): void {
    if (loss.kind === "refused") {
      const current = this.refused;
      this.refused = current
        ? { count: current.count + 1, firstAt: current.firstAt, lastAt: loss.at }
        : { count: 1, firstAt: loss.at, lastAt: loss.at };
    } else {
      this.unconfirmed = { value: loss.value };
    }
    this.flush();
  }

  /** From the feed after it handed out a seq (or refused one): reserve the next block in time. */
  onIssued(): void {
    this.flush();
  }

  /**
   * Only after a finished start: before it, the file and the last record are not settled. Never
   * past `MAX_SEQ`: there the reserved seqs run out and events are refused.
   */
  private needsReservation(): boolean {
    const feed = this.feed;
    return this.started && feed !== null && feed.room() < SEQ_BLOCK / 2 && feed.maxSeq() + SEQ_BLOCK <= MAX_SEQ;
  }

  /** Writes everything not yet saved; the sweep calls it too, for retries. */
  flush(): void {
    const feed = this.feed;
    if (!feed) return;
    if (this.writing) {
      this.again = true;
      return;
    }
    if (Date.now() < this.retryAt) return;
    const reserve = this.needsReservation();
    if (!this.refused && !this.unconfirmed && !reserve) return;
    const taken = { refused: this.refused, unconfirmed: this.unconfirmed };
    this.refused = null;
    this.unconfirmed = null;
    const target = feed.maxSeq() + SEQ_BLOCK;
    this.writing = true;
    void this.store
      .mutate((draft) => {
        if (taken.refused) draft.feedLoss = addEntries(draft.feedLoss, [{ reason: "refused", ...taken.refused }]);
        if (taken.unconfirmed) draft.feedUnconfirmed = taken.unconfirmed.value;
        if (reserve) draft.seqReservedThrough = Math.max(draft.seqReservedThrough, target);
      })
      .then(() => {
        if (reserve) feed.setLimit(0, target);
        this.writing = false;
        if (this.problem !== null && !this.refused && !this.unconfirmed) {
          this.problem = null;
        }
        this.onChange();
        if (this.again) {
          this.again = false;
          this.flush();
        }
      })
      .catch((error) => {
        // Put back what this write carried, under anything that arrived meanwhile.
        if (taken.refused) {
          const later = this.refused;
          this.refused = later
            ? { count: taken.refused.count + later.count, firstAt: taken.refused.firstAt, lastAt: later.lastAt }
            : taken.refused;
        }
        // Newer ranges replace these; only the latest go back.
        if (taken.unconfirmed && !this.unconfirmed) this.unconfirmed = taken.unconfirmed;
        this.writing = false;
        this.again = false;
        this.fail(error);
      });
  }

  private fail(error: unknown): void {
    this.retryAt = Date.now() + RETRY_MS;
    const message = error instanceof Error ? error.message : String(error);
    this.log(`saving the feed record failed: ${message}`);
    this.problem = `피드 기록(순번 예약, 누락 건수)을 저장하지 못했습니다. 30초마다 다시 시도합니다: ${message}`;
    this.onChange();
  }

  /** Shown with the plugin's problems: a failed write until one succeeds, and why the feed is held. */
  problems(): string[] {
    return [this.problem, this.holdNote].filter((text): text is string => text !== null);
  }

  /**
   * The user's confirmation: removes the entries up to the version the screen showed. Reports
   * only whether newer entries remain, so events and removed lines are never added together.
   */
  async acknowledge(version: number): Promise<{ cleared: boolean; newerRemain: boolean }> {
    let cleared = false;
    let newerRemain = false;
    await this.store.mutate((draft) => {
      cleared = draft.feedLoss.entries.some((entry) => entry.version <= version);
      newerRemain = draft.feedLoss.entries.some((entry) => entry.version > version);
      draft.feedLoss = { version: draft.feedLoss.version, entries: draft.feedLoss.entries.filter((entry) => entry.version > version) };
    });
    this.onChange();
    return { cleared, newerRemain };
  }

  view(): FeedLossView {
    const entries = this.store.get().feedLoss.entries;
    let firstAt: string | null = null;
    let lastAt: string | null = null;
    for (const entry of entries) {
      if (firstAt === null || entry.firstAt < firstAt) firstAt = entry.firstAt;
      if (lastAt === null || entry.lastAt > lastAt) lastAt = entry.lastAt;
    }
    const sum = (pick: (entry: FeedLossEntry) => boolean) =>
      entries.filter(pick).reduce((total, entry) => total + entry.count, 0);
    return {
      count: sum((entry) => entry.reason !== "unreadable"),
      unreadableLines: sum((entry) => entry.reason === "unreadable"),
      firstAt,
      lastAt,
      version: entries.length > 0 ? entries[entries.length - 1].version : this.store.get().feedLoss.version,
    };
  }
}
