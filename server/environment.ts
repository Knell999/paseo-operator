import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PauseReason } from "../shared/events";
import type { FingerprintRecord, StateStore } from "./state";

/** The manifest pins `requirements.paseo` to exactly this version (see OVERVIEW.md). */
export const PINNED_DAEMON_VERSION = "0.18.2";
/** This plugin's own installation is not part of the fingerprint. */
export const OWN_PLUGIN_ID = "operator";

export type FingerprintResult =
  | { ok: true; hash: string; summary: string[] }
  | { ok: false; missing: string[] };

const REASON_TEXT: Record<PauseReason["code"], string> = {
  fingerprint_unacknowledged: "격리 점검을 아직 확인하지 않았습니다",
  fingerprint_mismatch: "격리를 확인한 뒤 환경이 바뀌었습니다",
  fingerprint_unreadable: "환경 지문의 항목을 읽지 못했습니다",
  catalog_changed: "다른 플러그인이 설치·변경·리로드되었습니다",
  options_mismatch: "오퍼레이터의 도구 제한 옵션이 기대값과 다릅니다",
  state_corrupt: "state.json을 읽지 못했습니다",
};

/**
 * `confirmed`: this check read every item and it matches the acknowledged fingerprint.
 * `changed`: it differs, or nothing was acknowledged yet. `unconfirmed`: anything else, such as a
 * timeout, an exception, an unreadable item, a change during the check, or a failed state write.
 */
export type CheckOutcome = "confirmed" | "changed" | "unconfirmed";

/** A settled outcome is reused within the same generation for this long. */
const REUSE_MS = 30_000;
/** How long after the last attempt an unreadable fingerprint is read again on its own. */
export const UNREADABLE_RETRY_MS = 60_000;

class StaleComputation extends Error {}

/**
 * Watches what can attach tools to the operator: the daemon version, the Claude Code version the
 * provider runs, and every other configured plugin. A matching fingerprint means no trace of a
 * change, not a new proof of isolation; the isolation check and the user's acknowledgement are
 * the proof.
 */
export class EnvironmentGuard {
  private changeGen = 0;
  private running: Promise<CheckOutcome> | null = null;
  /**
   * The verdict of one generation. `confirmed` is published only after the state write of a
   * matching check succeeded. A new generation starts unconfirmed. A recheck within the same
   * generation keeps an earlier confirmation until it settles; if it fails, it is unconfirmed.
   */
  private verdict: { gen: number; status: "confirmed" | "unconfirmed" } = { gen: -1, status: "unconfirmed" };
  /**
   * The last settled outcome. A later call in the same generation within `REUSE_MS` uses it, so
   * a check that ended after its caller timed out is not thrown away. Only confirmed results are reused.
   */
  private lastSettled: { gen: number; outcome: CheckOutcome; at: number } | null = null;
  /** When the last check started; spaces out the retries of an unreadable fingerprint. */
  private lastAttemptAt = 0;
  private observedDaemonVersion: string | null = null;
  /** Why the last check could not finish, shown on the screen until a check finishes. */
  private failure: string | null = null;

  constructor(
    private readonly store: StateStore,
    private readonly paseo: () => PaseoApi | null,
    private readonly log: (message: string) => void,
    private readonly onChange: () => void,
    /** Called whenever a check settles, also after its caller stopped waiting. */
    private readonly onSettled: (outcome: CheckOutcome) => void = () => undefined,
  ) {}

  isPaused(): boolean {
    return this.store.get().pauseReasons.length > 0;
  }

  /**
   * True only after a completed check matched and nothing changed since, with no pause reason.
   * Read synchronously right before attaching tools or sending.
   */
  isConfirmedNow(): boolean {
    return this.verdict.status === "confirmed" && this.verdict.gen === this.changeGen && !this.isPaused();
  }

  /** `recompute()` bounded by a timeout; a timeout is `unconfirmed`. */
  async check(timeoutMs: number): Promise<CheckOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<CheckOutcome>((resolve) => {
      timer = setTimeout(() => resolve("unconfirmed"), timeoutMs);
    });
    try {
      return await Promise.race([this.recompute(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves once a running check has ended. */
  async idle(): Promise<void> {
    await this.running?.catch(() => undefined);
  }

  /** Why the last check did not finish, or null. */
  lastFailure(): string | null {
    return this.failure;
  }

  reasons(): readonly PauseReason[] {
    return this.store.get().pauseReasons;
  }

  /** `status.server_info` carries the daemon version when the daemon re-broadcasts it. */
  noteServerInfo(version: string | null): void {
    if (version) this.observedDaemonVersion = version;
    this.changeGen += 1;
    void this.recompute();
  }

  noteDaemonConfigChanged(): void {
    this.changeGen += 1;
    void this.recompute();
  }

  /** Any other plugin's catalog change pauses, even when the recomputed fingerprint is equal. */
  async noteCatalogChanged(pluginId: string): Promise<void> {
    if (pluginId === OWN_PLUGIN_ID) return;
    this.changeGen += 1;
    await this.addReason("catalog_changed", `플러그인 ${pluginId}`);
    void this.recompute();
  }

  /** Changes may have been missed: a new generation, and a pause only the user can clear. */
  async noteObservationLost(detail: string): Promise<void> {
    this.changeGen += 1;
    await this.addReason("catalog_changed", detail);
    void this.recompute();
  }

  async addReason(code: PauseReason["code"], detail?: string): Promise<void> {
    await this.store.mutate((draft) => {
      const text = detail ? `${REASON_TEXT[code]} (${detail})` : REASON_TEXT[code];
      const existing = draft.pauseReasons.find((reason) => reason.code === code);
      if (existing) existing.detail = text;
      else draft.pauseReasons.push({ code, detail: text, at: new Date().toISOString() });
    });
    this.onChange();
  }

  async clearReason(code: PauseReason["code"]): Promise<void> {
    if (!this.store.get().pauseReasons.some((reason) => reason.code === code)) return;
    await this.store.mutate((draft) => {
      draft.pauseReasons = draft.pauseReasons.filter((reason) => reason.code !== code);
    });
    this.onChange();
  }

  /**
   * An unreadable item (no connection yet, a transient error) is not a change the user must
   * look at: when it is the only pause reason, it is read again on a timer, at most once per
   * `UNREADABLE_RETRY_MS` since the last attempt and never while a check runs. The dispatcher
   * stops before checking while paused, so without this the reason would never clear. A
   * confirmed result wakes the dispatcher through `onSettled`; a failed one waits for the next
   * timer. Returns whether a check was started.
   */
  retryUnreadable(now: number = Date.now()): boolean {
    const reasons = this.store.get().pauseReasons;
    if (reasons.length === 0 || reasons.some((reason) => reason.code !== "fingerprint_unreadable")) return false;
    if (this.running || now - this.lastAttemptAt < UNREADABLE_RETRY_MS) return false;
    void this.recompute();
    return true;
  }

  /**
   * Recomputes the fingerprint. Concurrent callers share the check in progress. Only a change
   * event (a new generation) during the check discards its result and runs it again.
   */
  recompute(): Promise<CheckOutcome> {
    if (this.running) return this.running;
    // Only a confirmed result is reused. A failed one may have a passing cause (no connection yet,
    // a transient error); a changed one pauses anyway. REUSE_MS only skips recomputing: the
    // confirmation itself lasts until a change event, a pause, or a failed recheck.
    const last = this.lastSettled;
    if (last && last.outcome === "confirmed" && last.gen === this.changeGen && Date.now() - last.at < REUSE_MS) {
      return Promise.resolve(last.outcome);
    }
    let settled: CheckOutcome = "unconfirmed";
    this.lastAttemptAt = Date.now();
    this.running = (async () => {
      try {
        for (;;) {
          const startGen = this.changeGen;
          // A new generation has no confirmation yet; a recheck of the same one keeps it for now.
          if (this.verdict.gen !== startGen) this.verdict = { gen: startGen, status: "unconfirmed" };
          const outcome = await this.checkOnce(startGen);
          if (this.changeGen === startGen) {
            this.lastSettled = { gen: startGen, outcome, at: Date.now() };
            settled = outcome;
            return outcome;
          }
        }
      } finally {
        this.running = null;
        this.onSettled(settled);
      }
    })();
    return this.running;
  }

  private async checkOnce(startGen: number): Promise<CheckOutcome> {
    let result: FingerprintResult;
    try {
      result = await this.compute();
    } catch (error) {
      this.log(`fingerprint failed: ${String(error)}`);
      this.failure = `환경 지문 계산 실패: ${String(error)}`;
      this.settle(startGen, "unconfirmed");
      return "unconfirmed";
    }
    if (this.changeGen !== startGen) return "unconfirmed";
    try {
      return await this.apply(result, startGen);
    } catch (error) {
      if (!(error instanceof StaleComputation)) {
        this.log(`fingerprint state write failed: ${String(error)}`);
        this.failure = `환경 지문 결과를 저장하지 못했습니다: ${String(error)}`;
      }
      this.settle(startGen, "unconfirmed");
      return "unconfirmed";
    }
  }

  private settle(gen: number, status: "confirmed" | "unconfirmed"): void {
    if (this.verdict.gen === gen) this.verdict = { gen, status };
  }

  private async apply(result: FingerprintResult, startGen: number): Promise<CheckOutcome> {
    let outcome: CheckOutcome = "unconfirmed";
    await this.store.mutate((draft) => {
      if (this.changeGen !== startGen) throw new StaleComputation();
      const now = new Date().toISOString();
      const set = (code: PauseReason["code"], detail: string) => {
        const existing = draft.pauseReasons.find((reason) => reason.code === code);
        if (existing) existing.detail = detail;
        else draft.pauseReasons.push({ code, detail, at: now });
      };
      if (!result.ok) {
        set("fingerprint_unreadable", `${REASON_TEXT.fingerprint_unreadable}: ${result.missing.join(", ")}`);
        outcome = "unconfirmed";
        return;
      }
      draft.pauseReasons = draft.pauseReasons.filter((reason) => reason.code !== "fingerprint_unreadable");
      const acknowledged = draft.acknowledgedFingerprint;
      if (!acknowledged) {
        set("fingerprint_unacknowledged", REASON_TEXT.fingerprint_unacknowledged);
        outcome = "changed";
      } else if (acknowledged.hash !== result.hash) {
        // Stays until the user acknowledges again, even if the environment changes back.
        set("fingerprint_mismatch", `${REASON_TEXT.fingerprint_mismatch} (${diffSummary(acknowledged.summary, result.summary)})`);
        outcome = "changed";
      } else {
        outcome = "confirmed";
      }
    });
    this.failure = null;
    // Published after the write succeeded.
    this.settle(startGen, (outcome as CheckOutcome) === "confirmed" ? "confirmed" : "unconfirmed");
    this.onChange();
    return outcome;
  }

  /**
   * "격리 재확인": stores the current fingerprint. Refused if an item cannot be read or the
   * environment changes while it is computed. Option mismatches are not cleared here.
   */
  async acknowledge(): Promise<{ ok: boolean; message: string }> {
    const startGen = this.changeGen;
    const result = await this.compute();
    if (!result.ok) {
      return { ok: false, message: `지문 항목을 읽지 못해 재확인할 수 없습니다: ${result.missing.join(", ")}` };
    }
    try {
      await this.store.mutate((draft) => {
        if (this.changeGen !== startGen) throw new StaleComputation();
        const record: FingerprintRecord = { hash: result.hash, summary: result.summary, at: new Date().toISOString() };
        draft.acknowledgedFingerprint = record;
        draft.pauseReasons = draft.pauseReasons.filter(
          (reason) =>
            reason.code !== "fingerprint_unacknowledged" &&
            reason.code !== "fingerprint_mismatch" &&
            reason.code !== "fingerprint_unreadable" &&
            reason.code !== "catalog_changed",
        );
      });
    } catch (error) {
      if (error instanceof StaleComputation) {
        return { ok: false, message: "확인하는 동안 환경이 바뀌었습니다. 점검 절차를 다시 따른 뒤 다시 눌러 주세요." };
      }
      throw error;
    }
    // Published after the write.
    if (this.changeGen === startGen) {
      this.verdict = { gen: startGen, status: "confirmed" };
      this.lastSettled = { gen: startGen, outcome: "confirmed", at: Date.now() };
    }
    this.onChange();
    const remaining = this.store.get().pauseReasons;
    return remaining.length === 0
      ? { ok: true, message: "지문을 저장했습니다." }
      : { ok: true, message: `지문을 저장했습니다. 남은 사유: ${remaining.map((r) => r.detail).join(", ")}` };
  }

  async compute(): Promise<FingerprintResult> {
    const missing: string[] = [];
    const summary: string[] = [];
    const paseo = this.paseo();
    summary.push(`daemon=${this.observedDaemonVersion ?? PINNED_DAEMON_VERSION}`);

    if (!paseo) {
      return { ok: false, missing: ["Paseo 연결(Claude Code 버전, 플러그인 목록)"] };
    }
    try {
      const diagnostic = await paseo.providers.diagnostic("claude");
      const version = parseClaudeCodeVersion(diagnostic.diagnostic);
      if (version) summary.push(`claude-code=${version}`);
      else missing.push("Claude Code 버전");
    } catch {
      missing.push("Claude Code 버전");
    }
    try {
      const plugins = (await paseo.config.get()).config.plugins ?? {};
      for (const id of Object.keys(plugins).sort()) {
        if (id === OWN_PLUGIN_ID) continue;
        const entry = plugins[id] as { source?: string; path?: string; enabled?: boolean };
        if (entry.enabled === false) {
          summary.push(`plugin=${id} enabled=false`);
          continue;
        }
        if (typeof entry.path !== "string") {
          missing.push(`플러그인 ${id}의 설치 루트`);
          continue;
        }
        try {
          const root = await realpath(entry.path);
          const tree = await hashTree(root);
          summary.push(`plugin=${id} source=${entry.source ?? "?"} enabled=true root=${root} tree=${tree}`);
        } catch {
          missing.push(`플러그인 ${id}의 설치 루트`);
        }
      }
    } catch {
      missing.push("플러그인 목록");
    }
    if (missing.length > 0) return { ok: false, missing };
    const hash = createHash("sha256").update(summary.join("\n")).digest("hex");
    return { ok: true, hash, summary };
  }
}

export function parseClaudeCodeVersion(diagnostic: string): string | null {
  const match = /^\s*Version:\s*(.+?)\s*$/m.exec(diagnostic);
  return match ? match[1] : null;
}

function diffSummary(before: string[], after: string[]): string {
  const name = (line: string) => line.split(" ")[0];
  const changed = new Set<string>();
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  for (const line of after) if (!beforeSet.has(line)) changed.add(name(line));
  for (const line of before) if (!afterSet.has(line)) changed.add(name(line));
  return [...changed].join(", ") || "알 수 없음";
}

/**
 * Hash of an installation root. Source files contribute their content; files under
 * `node_modules` contribute path, size and modification time. Symbolic links are followed;
 * a directory already visited (by device and inode) is recorded once, which ends link cycles.
 * Unreadable entries below the root contribute their error code, so a permission change also
 * changes the hash; an unreadable root throws. `.git` directories are skipped.
 */
export async function hashTree(root: string): Promise<string> {
  const hash = createHash("sha256");
  const lines: string[] = [];
  const visited = new Set<string>();

  async function walk(dir: string, inModules: boolean): Promise<void> {
    const isRoot = dir === root;
    let info;
    try {
      info = await stat(dir);
    } catch (error) {
      // An unreadable installation root is "not read", not a hash input.
      if (isRoot) throw error;
      lines.push(`!${relative(root, dir)} ${errorCode(error)}`);
      return;
    }
    const key = `${info.dev}:${info.ino}`;
    if (visited.has(key)) {
      lines.push(`@${relative(root, dir)} seen`);
      return;
    }
    visited.add(key);
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch (error) {
      if (isRoot) throw error;
      lines.push(`!${relative(root, dir)} ${errorCode(error)}`);
      return;
    }
    for (const name of names) {
      // Version control data is not loaded by Paseo; git work in a plugin folder is not a change.
      if (name === ".git") continue;
      const path = join(dir, name);
      const rel = relative(root, path);
      let entry;
      try {
        entry = await stat(path);
      } catch (error) {
        lines.push(`!${rel} ${errorCode(error)}`);
        continue;
      }
      const modules = inModules || name === "node_modules";
      if (entry.isDirectory()) {
        await walk(path, modules);
      } else if (modules) {
        lines.push(`m ${rel} ${entry.size} ${entry.mtimeMs}`);
      } else {
        try {
          const content = await readFile(path);
          lines.push(`f ${rel} ${createHash("sha256").update(content).digest("hex")}`);
        } catch (error) {
          lines.push(`!${rel} ${errorCode(error)}`);
        }
      }
    }
  }

  await walk(root, false);
  hash.update(lines.join("\n"));
  return hash.digest("hex");
}

function errorCode(error: unknown): string {
  return (error as { code?: string })?.code ?? "error";
}
