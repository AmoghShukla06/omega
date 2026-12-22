// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { FrameItemAccumulator } from "./useFrameItems.js";

describe("FrameItemAccumulator", () => {
  it("replays 300k indexed frames without scanning the accumulated list", () => {
    const frames = 300_000;
    let keyCalls = 0;
    let sameCalls = 0;
    const accumulator = new FrameItemAccumulator<{ sequence: number }>(
      () => {
        sameCalls += 1;
        return false;
      },
      (item) => {
        keyCalls += 1;
        return item.sequence;
      },
    );

    for (let sequence = 0; sequence < frames; sequence += 1) accumulator.add({ sequence });
    for (let sequence = 0; sequence < frames; sequence += 1) accumulator.add({ sequence });

    document.body.dataset.replayedFrames = String(accumulator.items.length);
    expect(accumulator.items).toHaveLength(frames);
    expect(keyCalls).toBe(frames * 2);
    expect(sameCalls).toBe(0);
    expect(document.body.dataset.replayedFrames).toBe("300000");
  });
});
