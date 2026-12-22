import { describe, expect, it } from "vitest";
import { COMPACT_SUMMARY_HEADER } from "../auto-compaction.js";
import {
  liveHistoryContext,
  liveHistoryTrimStart,
  MAX_LIVE_HISTORY_MESSAGES,
} from "./history-window.js";
import type { Message } from "@omega/core";

const turn = (index: number): Message[] => [
  { role: "user", content: `question ${index}` },
  { role: "assistant", content: `answer ${index}` },
];

describe("live history window", () => {
  it("keeps the newest complete turn at the bounded limit", () => {
    const history = Array.from({ length: 50 }, (_, index) => turn(index)).flat();
    const start = liveHistoryTrimStart(history, 10);
    expect(history.slice(start)).toEqual(history.slice(-10));
    expect(history[start]?.role).toBe("user");
  });

  it("does not split a turn when a tool row sits before the next user turn", () => {
    const history: Message[] = [
      ...turn(0),
      { role: "tool", content: "tool output" },
      { role: "assistant", content: "tool answer" },
      ...turn(1),
      ...turn(2),
    ];
    const start = liveHistoryTrimStart(history, 5);
    expect(history.slice(start).map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  it("uses the default bound", () => {
    expect(
      liveHistoryTrimStart(
        Array.from({ length: MAX_LIVE_HISTORY_MESSAGES + 1 }, () => ({
          role: "user",
          content: "x",
        })),
      ),
    ).toBe(1);
  });

  it("returns a bounded model view without mutating the complete transcript", () => {
    const history = Array.from({ length: 40 }, (_, index) => turn(index)).flat();
    const view = liveHistoryContext(history, 10);
    expect(history).toHaveLength(80);
    expect(view).toEqual(history.slice(-10));
  });

  it("keeps an earlier compaction summary in the bounded model view", () => {
    const history: Message[] = [
      { role: "user", content: `${COMPACT_SUMMARY_HEADER}\nolder context` },
      ...Array.from({ length: 40 }, (_, index) => turn(index)).flat(),
    ];
    const view = liveHistoryContext(history, 10);
    expect(view[0]?.content).toContain(COMPACT_SUMMARY_HEADER);
    expect(view.slice(1)).toEqual(history.slice(-10));
    expect(history).toHaveLength(81);
  });

  it("does not treat a steer row as the start of a conversational turn", () => {
    const history: Message[] = [
      { role: "user", content: "original question" },
      { role: "assistant", content: "original answer" },
      {
        role: "user",
        content: "[tool convergence guard] keep going",
        metadata: { omegaSyntheticTurn: "steering" },
      },
      { role: "assistant", content: "continued answer" },
      ...turn(1),
    ];
    expect(liveHistoryTrimStart(history, 4)).toBe(4);
    expect(liveHistoryContext(history, 4)).toEqual(history.slice(4));
  });
});
