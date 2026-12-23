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

  it("keeps text that comes back to the composer while Enter is held", () => {
    const hold = createTrustEnterHold();
    for (const typed of ["", "my draft"]) {
      hold.answered(typed);
      pass(33);
      hold.holds(typed);
      hold.returned(typed, `unsent\n${typed}`);
      hold.returned(`unsent\n${typed}`, `unsent\nsecond\n${typed}`);
      for (let repeat = 0; repeat < 60; repeat += 1) {
        expect(hold.holds(`unsent\nsecond\n${typed}`)).toBe(true);
        pass(33);
      }
      pass(TRUST_ENTER_REPEAT_MS + 100);
      expect(hold.holds(`unsent\nsecond\n${typed}`)).toBe(false);
    }
    hold.answered("list");
    hold.returned("list the files", "unsent\nlist the files");
    expect(hold.holds("unsent\nlist the files")).toBe(false);
  });

  it("ends as soon as the text is edited, and never holds an empty composer", () => {
    const hold = createTrustEnterHold();
    hold.answered("list");
    expect(hold.holds("list the files")).toBe(false);
    expect(hold.holds("list")).toBe(false);
    hold.answered("  ");
    expect(hold.holds("  ")).toBe(false);
    expect(hold.holds("typed after the card")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
