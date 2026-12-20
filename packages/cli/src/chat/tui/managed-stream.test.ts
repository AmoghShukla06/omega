import { describe, expect, it } from "vitest";

import {
  ManagedRunStream,
  type ManagedStreamFrame,
  type ManagedStreamSource
} from "./managed-stream.js";

function durable(sequence: number, type = "activity"): ManagedStreamFrame {
  return {
    id: sequence,
    event: {
      type,
      seq: sequence,
      conversationId: "conversation-1"
    }
  };
}

function streamOf(frames: readonly ManagedStreamFrame[], failure?: Error): AsyncIterable<ManagedStreamFrame> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) yield frame;
      if (failure !== undefined) throw failure;
    }
  };
}

function stalledStream(): AsyncIterable<ManagedStreamFrame> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise<IteratorResult<ManagedStreamFrame>>(() => undefined),
        return: async () => ({ done: true, value: undefined as never })
      };
    }
  };
}

describe("ManagedRunStream", () => {
  it("lets two concurrent TUI windows converge on the same durable sequence", async () => {
    const source: ManagedStreamSource = {
      streamEvents: () => streamOf([durable(1, "message"), durable(1, "message"), durable(2, "activity"), durable(3, "done")])
    };
    const seenA: number[] = [];
    const seenB: number[] = [];
    const make = (seen: number[]) => new ManagedRunStream(source, {
      onFrame: (frame) => { if ("id" in frame && frame.id !== undefined) seen.push(frame.id); },
      onCursor: () => undefined,
      onTerminalError: (error) => { throw error; }
    }, { sleep: async () => undefined });

    await Promise.all([make(seenA).start("conversation-1"), make(seenB).start("conversation-1")]);

    expect(seenA).toEqual([1, 2, 3]);
    expect(seenB).toEqual(seenA);
    expect(new Set(seenA).size).toBe(seenA.length);
    expect(new Set(seenB).size).toBe(seenB.length);
  });

  it("reconnects from the last durable sequence and never replays accepted frames", async () => {
    const after: number[] = [];
    const source: ManagedStreamSource = {
      streamEvents(_conversationId, options) {
        after.push(options.after);
        return after.length === 1
          ? streamOf([durable(1)], new Error("socket closed"))
          : streamOf([durable(1), durable(2), durable(3, "done")]);
      }
    };
    const seen: number[] = [];
    const reconnects: Array<{ attempt: number; after: number; delayMs: number }> = [];
    const stream = new ManagedRunStream(source, {
      onFrame: (frame) => {
        if ("id" in frame && frame.id !== undefined) seen.push(frame.id);
      },
      onCursor: () => undefined,
      onReconnect: (details) => reconnects.push(details),
      onTerminalError: (error) => { throw error; }
    }, { sleep: async () => undefined });

    await stream.start("conversation-1");

    expect(after).toEqual([0, 1]);
    expect(seen).toEqual([1, 2, 3]);
    expect(reconnects).toEqual([{ attempt: 1, after: 1, delayMs: 150 }]);
  });

  it("rejects a durable sequence gap and retries from the last accepted cursor", async () => {
    const after: number[] = [];
    const gaps: Array<{ expected: number; received: number; after: number }> = [];
    const terminal: unknown[] = [];
    const source: ManagedStreamSource = {
      streamEvents(_conversationId, options) {
        after.push(options.after);
        return streamOf([durable(2)]);
      }
    };
    const stream = new ManagedRunStream(source, {
      onFrame: () => undefined,
      onCursor: () => undefined,
      onGap: (gap) => gaps.push(gap),
      onTerminalError: (error) => terminal.push(error)
    }, { maxReconnects: 2, sleep: async () => undefined });

    await stream.start("conversation-1");

    expect(after).toEqual([0, 0, 0]);
    expect(gaps).toEqual([
      { expected: 1, received: 2, after: 0 },
      { expected: 1, received: 2, after: 0 },
      { expected: 1, received: 2, after: 0 }
    ]);
    expect(terminal[0]).toMatchObject({ name: "ManagedStreamGapError", expected: 1, received: 2 });
  });

  it("marks a silent stream stalled and reconnects from its last cursor", async () => {
    const after: number[] = [];
    const stalled: Array<{ after: number; idleMs: number }> = [];
    let attempts = 0;
    const source: ManagedStreamSource = {
      streamEvents(_conversationId, options) {
        after.push(options.after);
        attempts += 1;
        return attempts === 1 ? stalledStream() : streamOf([durable(1, "done")]);
      }
    };
    const stream = new ManagedRunStream(source, {
      onFrame: () => undefined,
      onCursor: () => undefined,
      onStalled: (details) => stalled.push(details),
      onTerminalError: (error) => { throw error; }
    }, { idleDeadlineMs: 10, sleep: async () => undefined });

    await stream.start("conversation-1");

    expect(stalled).toEqual([{ after: 0, idleMs: 10 }]);
    expect(after).toEqual([0, 0]);
  });

  it("uses bounded exponential backoff for repeated disconnects", async () => {
    const delays: number[] = [];
    const source: ManagedStreamSource = {
      streamEvents() {
        return streamOf([]);
      }
    };
    const terminal: unknown[] = [];
    const stream = new ManagedRunStream(source, {
      onFrame: () => undefined,
      onCursor: () => undefined,
      onTerminalError: (error) => terminal.push(error)
    }, {
      maxReconnects: 3,
      initialBackoffMs: 10,
      maxBackoffMs: 25,
      sleep: async (ms) => { delays.push(ms); }
    });

    await stream.start("conversation-1");

    expect(delays).toEqual([10, 20, 25]);
    expect(terminal[0]).toMatchObject({ name: "ManagedStreamDisconnectedError" });
  });
});
