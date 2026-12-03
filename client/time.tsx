import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { type StyleProp, Text, type TextStyle } from "react-native";
import { strings } from "./strings";

const TICK_MS = 30_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

interface Clock {
  subscribe(listener: () => void): () => void;
  now(): number;
  start(): () => void;
}

function createClock(): Clock {
  let now = Date.now();
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    now: () => now,
    start() {
      const timer = setInterval(() => {
        now = Date.now();
        for (const listener of listeners) listener();
      }, TICK_MS);
      return () => clearInterval(timer);
    },
  };
}

const ClockContext = createContext<Clock | null>(null);

/** Ticks while mounted. Only `RelativeTime` subscribes, so a tick re-renders only those leaves. */
export function ClockProvider({ children }: { children: ReactNode }) {
  const [clock] = useState(createClock);
  useEffect(() => clock.start(), [clock]);
  return <ClockContext.Provider value={clock}>{children}</ClockContext.Provider>;
}

function useNow(): number {
  const clock = useContext(ClockContext);
  if (!clock) throw new Error("RelativeTime must render inside ClockProvider");
  return useSyncExternalStore(clock.subscribe, clock.now);
}

function elapsedMs(iso: string, now: number): number | null {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : Math.max(0, now - time);
}

/** "방금 전", "5분 전": how long ago something happened. */
export function formatAgo(iso: string, now: number): string | null {
  const elapsed = elapsedMs(iso, now);
  if (elapsed === null) return null;
  if (elapsed < MINUTE_MS) return strings.agoJustNow;
  if (elapsed < HOUR_MS) return strings.agoMinutes(Math.floor(elapsed / MINUTE_MS));
  if (elapsed < DAY_MS) return strings.agoHours(Math.floor(elapsed / HOUR_MS));
  return strings.agoDays(Math.floor(elapsed / DAY_MS));
}

/** "방금", "5분째": how long a state has lasted. */
export function formatElapsed(iso: string, now: number): string | null {
  const elapsed = elapsedMs(iso, now);
  if (elapsed === null) return null;
  if (elapsed < MINUTE_MS) return strings.elapsedJustNow;
  if (elapsed < HOUR_MS) return strings.elapsedMinutes(Math.floor(elapsed / MINUTE_MS));
  if (elapsed < DAY_MS) return strings.elapsedHours(Math.floor(elapsed / HOUR_MS));
  return strings.elapsedDays(Math.floor(elapsed / DAY_MS));
}

export function RelativeTime({
  iso,
  mode,
  style,
}: {
  iso: string;
  mode: "ago" | "elapsed";
  style?: StyleProp<TextStyle>;
}) {
  const now = useNow();
  const text = mode === "ago" ? formatAgo(iso, now) : formatElapsed(iso, now);
  if (text === null) return null;
  return (
    <Text numberOfLines={1} style={style}>
      {text}
    </Text>
  );
}
