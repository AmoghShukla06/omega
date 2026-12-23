import { useEffect, useState } from "react";
import type { TuiStatus } from "./types.js";

/** How long a prompt-cache write lives, by its TTL. */
export const CACHE_TTL_MS = { "5m": 5 * 60_000, "1h": 60 * 60_000 } as const;

/**
 * The clock the status bar reads for its cold-cache warning. It is not an animation: it wakes once, when the
 * cache written by the last request expires, so the warning shows without waiting for another status update.
 */
export function useCacheExpiryClock(
  status: Pick<TuiStatus, "busy" | "cacheWriteTracking" | "cacheWriteTtl" | "lastRequestAtMs">,
): number {
  const [clockMs, setClockMs] = useState(() => Date.now());
  useEffect(() => {
    const { cacheWriteTtl, lastRequestAtMs } = status;
    if (
      status.busy ||
      status.cacheWriteTracking === false ||
      cacheWriteTtl === undefined ||
      lastRequestAtMs === undefined ||
      !Number.isFinite(lastRequestAtMs)
    ) {
      return;
    }
    const delayMs = lastRequestAtMs + CACHE_TTL_MS[cacheWriteTtl] - Date.now();
    if (delayMs <= 0) {
      setClockMs(Date.now());
      return;
    }
    const timer = setTimeout(() => setClockMs(Date.now()), delayMs + 1);
    return () => clearTimeout(timer);
  }, [status.busy, status.cacheWriteTracking, status.cacheWriteTtl, status.lastRequestAtMs]);
  return clockMs;
}
