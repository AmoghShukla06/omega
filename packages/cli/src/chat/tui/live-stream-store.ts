import type { TuiThinking } from "./types.js";

/** Keep the live render bounded while retaining the complete answer for settle. */
export const LIVE_STREAM_TAIL_MAX_CHARS = 16_384;

export interface LiveStreamSnapshot {
  /** The bounded tail used by the repainting live region. */
  readonly streaming: string;
  readonly thinking: TuiThinking | undefined;
  readonly statusLabel: string | undefined;
}

export interface LiveStreamStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => LiveStreamSnapshot;
  /** The complete streamed answer, joined only when a consumer needs to settle it. */
  readonly getStreamText: () => string;
  readonly appendDelta: (text: string) => void;
  readonly setThinking: (thinking: TuiThinking | undefined) => void;
  readonly setStatusLabel: (statusLabel: string | undefined) => void;
  readonly clearStream: () => void;
  readonly clearAll: () => void;
}

export function createLiveStreamStore(): LiveStreamStore {
  let chunks: string[] = [];
  let tail = "";
  let snapshot: LiveStreamSnapshot = {
    streaming: "",
    thinking: undefined,
    statusLabel: undefined,
  };
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };
  const updateStreamingSnapshot = (): void => {
    snapshot = { ...snapshot, streaming: tail };
  };
  const appendTail = (text: string): void => {
    const mergedLength = tail.length + text.length;
    if (mergedLength <= LIVE_STREAM_TAIL_MAX_CHARS) {
      tail += text;
      return;
    }

    const merged = tail + text;
    const cutAt = merged.length - LIVE_STREAM_TAIL_MAX_CHARS;
    const nextLine = merged.indexOf("\n", cutAt);
    const nextTail = nextLine >= 0 ? merged.slice(nextLine + 1) : merged.slice(cutAt);
    // Keep a non-empty preview when the stream ends with a newline. Without this, a newline-only
    // tail would make the live region disappear before the settle frame consumes the full answer.
    tail = nextTail.length > 0 ? nextTail : merged.slice(cutAt);
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    getStreamText: () => chunks.join(""),
    appendDelta: (text) => {
      if (text.length === 0) return;
      chunks.push(text);
      appendTail(text);
      updateStreamingSnapshot();
      notify();
    },
    setThinking: (thinking) => {
      if (
        snapshot.thinking?.text === thinking?.text &&
        snapshot.thinking?.streaming === thinking?.streaming
      ) {
        return;
      }
      snapshot = { ...snapshot, thinking };
      notify();
    },
    setStatusLabel: (statusLabel) => {
      if (snapshot.statusLabel === statusLabel) return;
      snapshot = { ...snapshot, statusLabel };
      notify();
    },
    clearStream: () => {
      if (chunks.length === 0 && snapshot.thinking === undefined) return;
      chunks = [];
      tail = "";
      snapshot = { ...snapshot, streaming: "", thinking: undefined };
      notify();
    },
    clearAll: () => {
      if (
        chunks.length === 0 &&
        snapshot.thinking === undefined &&
        snapshot.statusLabel === undefined
      ) {
        return;
      }
      chunks = [];
      tail = "";
      snapshot = { streaming: "", thinking: undefined, statusLabel: undefined };
      notify();
    },
  };
}
