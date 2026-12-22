import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTrustEnterHold,
  TRUST_ENTER_HOLD_MS,
  TRUST_ENTER_REPEAT_MS,
} from "./trust-enter-hold.js";

describe("the Enter that answered the trust card", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const pass = (ms: number): void => void vi.advanceTimersByTime(ms);

  it("does not send the kept text when doubled, and a later Enter does", () => {
    const hold = createTrustEnterHold();
    hold.answered("list the files");
    pass(200);
    expect(hold.holds("list the files")).toBe(true);
    pass(TRUST_ENTER_HOLD_MS);
    expect(hold.holds("list the files")).toBe(false);
  });

  it("does not send it while held, however long, and the next press does", () => {
    const hold = createTrustEnterHold();
    hold.answered("!touch RAN");
    pass(600);
    for (let repeat = 0; repeat < 200; repeat += 1) {
      expect(hold.holds("!touch RAN")).toBe(true);
      pass(33);
    }
    pass(TRUST_ENTER_REPEAT_MS + 100);
    expect(hold.holds("!touch RAN")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not count the time the process was too busy to read the terminal", () => {
    const hold = createTrustEnterHold();
    hold.answered("!touch RAN");
    for (let stall = 0; stall < 3; stall += 1) {
      vi.setSystemTime(Date.now() + 5_000);
      pass(50);
      expect(hold.holds("!touch RAN")).toBe(true);
    }
  });

  it("ends as soon as the text is edited, and never starts without kept text", () => {
    const hold = createTrustEnterHold();
    hold.answered("list");
    expect(hold.holds("list the files")).toBe(false);
    expect(hold.holds("list")).toBe(false);
    hold.answered("  ");
    expect(hold.holds("  ")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
