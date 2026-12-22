import type { TuiThinking } from "./types.js";

export interface LiveStreamSnapshot {
  readonly streaming: string;
  readonly thinking: TuiThinking | undefined;
  readonly statusLabel: string | undefined;
}

export interface LiveStreamStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => LiveStreamSnapshot;
  readonly appendDelta: (text: string) => void;
  readonly setThinking: (thinking: TuiThinking | undefined) => void;
  readonly setStatusLabel: (statusLabel: string | undefined) => void;
  readonly clearStream: () => void;
  readonly clearAll: () => void;
}

export function createLiveStreamStore(): LiveStreamStore {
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

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    appendDelta: (text) => {
      if (text.length === 0) return;
      snapshot = { ...snapshot, streaming: snapshot.streaming + text };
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
      if (snapshot.streaming.length === 0 && snapshot.thinking === undefined) return;
      snapshot = { ...snapshot, streaming: "", thinking: undefined };
      notify();
    },
    clearAll: () => {
      if (
        snapshot.streaming.length === 0 &&
        snapshot.thinking === undefined &&
        snapshot.statusLabel === undefined
      ) {
        return;
      }
      snapshot = { streaming: "", thinking: undefined, statusLabel: undefined };
      notify();
    },
  };
}
