import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { createContext, useContext, useSyncExternalStore } from "react";
import {
  operatorFeed,
  type ActionView,
  type BatchView,
  type FeedMessage,
  type OperatorEvent,
  type OperatorStatus,
} from "../shared/events";

type SetTimeoutFn = typeof setTimeout;
type Timer = ReturnType<SetTimeoutFn> | null;

const MAX_EVENTS = 500;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** A subscription that lived this long resets the retry delay; a shorter one keeps it growing. */
const STABLE_MS = 30_000;

export interface FeedState {
  readonly connected: boolean;
  readonly error: string | null;
  readonly events: readonly OperatorEvent[];
  readonly actions: ReadonlyMap<string, ActionView>;
  readonly batches: readonly BatchView[];
  readonly status: OperatorStatus | null;
}

export interface FeedStore {
  subscribe(listener: () => void): () => void;
  getState(): FeedState;
  dispose(): void;
}

const EMPTY: FeedState = {
  connected: false,
  error: null,
  events: [],
  actions: new Map(),
  batches: [],
  status: null,
};

/**
 * One `operator.feed` subscription per installation, opened from `contribute()` so it runs
 * whenever the app is connected, not only while a screen is mounted. Reopened when it fails or
 * closes; every new subscription starts with a fresh snapshot.
 */
export function createFeedStore(client: PluginClientContext): FeedStore {
  let state: FeedState = EMPTY;
  const listeners = new Set<() => void>();
  let handle: PluginSubscriptionHandle | null = null;
  let currentToken: object | null = null;
  let retryTimer: Timer = null;
  let retryDelay = RETRY_MIN_MS;
  /** When the current subscription delivered its snapshot. */
  let healthySince: number | null = null;
  let disposed = false;

  const set = (next: FeedState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const apply = (message: FeedMessage) => {
    switch (message.type) {
      case "snapshot":
        healthySince = Date.now();
        set({
          connected: true,
          error: null,
          events: [...message.events].sort((a, b) => a.seq - b.seq).slice(-MAX_EVENTS),
          actions: new Map(message.actions.map((action) => [action.id, action])),
          batches: message.batches,
          status: message.status,
        });
        return;
      case "event": {
        // The same seq again is an update of that event (a late directive link), not a duplicate.
        const index = state.events.findIndex((event) => event.seq === message.event.seq);
        if (index >= 0) {
          const events = [...state.events];
          events[index] = message.event;
          set({ ...state, events });
          return;
        }
        const events = [...state.events, message.event].sort((a, b) => a.seq - b.seq).slice(-MAX_EVENTS);
        set({ ...state, events });
        return;
      }
      case "action": {
        const actions = new Map(state.actions);
        actions.set(message.action.id, message.action);
        pruneFinished(actions);
        set({ ...state, actions });
        return;
      }
      case "batch":
        set({ ...state, batches: message.batches });
        return;
      case "status":
        set({ ...state, status: message.status });
        return;
    }
  };

  /**
   * `onClosed` also fires when the handler fails or an event fails the schema, possibly right
   * after a valid snapshot; the delay therefore resets only after a subscription stayed up for
   * `STABLE_MS`, so a repeating failure backs off to 30 seconds instead of looping every second.
   */
  const scheduleRetry = (error: string | null) => {
    if (disposed) return;
    if (healthySince !== null && Date.now() - healthySince >= STABLE_MS) retryDelay = RETRY_MIN_MS;
    healthySince = null;
    set({ ...state, connected: false, error });
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      open();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  };

  const open = () => {
    if (disposed) return;
    handle?.();
    // Messages of a replaced subscription are ignored: only the current one changes the state.
    const token = {};
    currentToken = token;
    const current = client.subscribe(
      operatorFeed,
      {},
      (message) => {
        if (currentToken === token) apply(message);
      },
      {
        onClosed: ({ error }) => {
          if (handle === current) scheduleRetry(error?.message ?? null);
        },
      },
    );
    handle = current;
    current.ready.catch((error: unknown) => {
      if (handle === current) scheduleRetry(error instanceof Error ? error.message : String(error));
    });
  };

  open();

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state,
    dispose() {
      disposed = true;
      currentToken = null;
      if (retryTimer) clearTimeout(retryTimer);
      handle?.();
      handle = null;
      listeners.clear();
    },
  };
}

const KEEP_FINISHED_ACTIONS = 100;

/** Waiting and running proposals stay; finished ones keep the latest 100. */
function pruneFinished(actions: Map<string, ActionView>): void {
  const finished = [...actions.values()]
    .filter((action) => action.status !== "pending" && action.status !== "executing")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const action of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED_ACTIONS))) {
    actions.delete(action.id);
  }
}

export const FeedStoreContext = createContext<FeedStore | null>(null);

export function useFeed<T>(select: (state: FeedState) => T): T {
  const store = useContext(FeedStoreContext);
  if (!store) throw new Error("useFeed must render inside FeedStoreContext");
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}

/** Null outside a provider, as in a timeline card rendered before the store exists. */
export function useOptionalFeed<T>(select: (state: FeedState) => T, fallback: T): T {
  const store = useContext(FeedStoreContext);
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    () => (store ? select(store.getState()) : fallback),
  );
}

function noopSubscribe(): () => void {
  return () => undefined;
}
