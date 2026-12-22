// The items a run's stream carries (a tree's events, a society's frames, a turn's agent runs, a run's handoffs): one
// concern. It reads the run's `custom` or `events` stream from the start (the stored part replays from the run's durable log, then live frames follow while the run
// executes) and keeps each valid item once, in order. A dropped stream resumes after the last frame it got; nothing
// is synthesised.

import { useEffect, useState } from "react";
import type { StudioModeFrame } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";

export type ItemStreamState = "idle" | "reading" | "live" | "ended" | "failed";

export interface StreamItems<T> {
  readonly items: readonly T[];
  readonly state: ItemStreamState;
}

/** The connection when a provider is mounted, else undefined (a turn also renders on its own). */
function connectionIfMounted(): ReturnType<typeof useConnection> | undefined {
  try { return useConnection(); } catch { return undefined; }
}

/** What follows one stream: which of its modes, how to take an item out of a frame, and when to read it. */
export interface FrameItemsSpec<T> {
  readonly runId: string | undefined;
  readonly mode: "custom" | "events";
  /** An item out of a frame, or undefined for a frame that carries none. */
  readonly read: (frame: StudioModeFrame) => T | undefined;
  /** Whether two items are one: the second is dropped. */
  readonly same: (a: T, b: T) => boolean;
  /** A change (a Continue) reads the stream again. */
  readonly follow?: number;
  /** False reads nothing. */
  readonly enabled?: boolean;
}

/** Follows `runId`'s frames of one mode, none without a connection that can stream a run. */
export function useFrameItems<T>({ runId, mode, read, same, follow = 0, enabled = true }: FrameItemsSpec<T>): StreamItems<T> {
  const value = connectionIfMounted();
  const connection = value?.connection, epoch = value?.epoch;
  const [got, setRead] = useState<{ readonly runId: string | undefined } & StreamItems<T>>({ runId: undefined, items: [], state: "idle" });
  const ready = value?.gate?.kind === "ready" && enabled;
  useEffect(() => {
    if (runId === undefined || !ready || connection === undefined || typeof connection.api?.streamRunModes !== "function") return;
    setRead({ runId, items: [], state: "reading" });
    const controller = new AbortController();
    const stream = connection.api.streamRunModes(runId, [mode], {
      lastEventId: "0",
      signal: controller.signal,
      onFrame: (frame) => {
        if (frame.event === "studio.replayed") { setRead((current) => ({ ...current, state: "live" })); return; }
        if (frame.event === "studio.end") { setRead((current) => ({ ...current, state: "ended" })); return; }
        if (frame.event !== mode) return;
        let parsed: StudioModeFrame;
        try { parsed = JSON.parse(frame.data) as StudioModeFrame; } catch { return; }
        const item = read(parsed);
        if (item === undefined) return;
        setRead((current) => current.runId !== runId || current.items.some((have) => same(have, item)) ? current : { ...current, items: [...current.items, item] });
      },
      onReconnect: (_attempt, error) => { if (error !== undefined) connection.report(error); }
    });
    stream.done.catch(() => { if (!controller.signal.aborted) setRead((current) => ({ ...current, state: "failed" })); });
    return () => controller.abort();
  // `read` and `same` stay the same pair for a screen's life, so they are not dependencies.
  }, [connection, runId, epoch, ready, follow, mode]);
  return got.runId === runId && enabled ? { items: got.items, state: got.state } : { items: [], state: runId === undefined ? "idle" : "reading" };
}
