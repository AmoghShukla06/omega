import { describe, expect, it } from "vitest";
import { createLiveStreamStore, LIVE_STREAM_TAIL_MAX_CHARS } from "./live-stream-store.js";

describe("live stream store", () => {
  it("keeps the complete answer separate from the bounded live-render tail", () => {
    const store = createLiveStreamStore();
    const chunks = Array.from({ length: 3_000 }, (_, index) => `line-${index}\n`);

    for (const chunk of chunks) {
      store.appendDelta(chunk);
    }

    expect(store.getStreamText()).toBe(chunks.join(""));
    expect(store.getSnapshot().streaming.length).toBeLessThanOrEqual(LIVE_STREAM_TAIL_MAX_CHARS);
    expect(store.getSnapshot().streaming).toContain("line-2999");
    expect(store.getSnapshot().streaming).not.toContain("line-0");
  });

  it("clears the full stream, not only the visible tail", () => {
    const store = createLiveStreamStore();
    store.appendDelta("first\n");
    store.appendDelta("second");
    store.setStatusLabel("streaming");

    store.clearStream();

    expect(store.getStreamText()).toBe("");
    expect(store.getSnapshot()).toEqual({
      streaming: "",
      thinking: undefined,
      statusLabel: "streaming",
    });
  });
});
