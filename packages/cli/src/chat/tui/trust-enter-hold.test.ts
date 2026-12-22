import { describe, expect, it } from "vitest";
import {
  createTrustEnterHold,
  TRUST_ENTER_HOLD_MS,
  TRUST_ENTER_REPEAT_MS,
} from "./trust-enter-hold.js";

function holdAt(): {
  readonly hold: ReturnType<typeof createTrustEnterHold>;
  readonly pass: (ms: number) => void;
} {
  let at = 1_000;
  return {
    hold: createTrustEnterHold(() => at),
    pass: (ms) => {
      at += ms;
    },
  };
}

describe("the Enter that answered the trust card", () => {
  it("does not send the kept text when doubled, and a later Enter does", () => {
    const { hold, pass } = holdAt();
    hold.answered("list the files");
    pass(200);
    expect(hold.holds("list the files")).toBe(true);
    pass(TRUST_ENTER_HOLD_MS);
    expect(hold.holds("list the files")).toBe(false);
  });

  it("does not send it while held, however long, and the next press does", () => {
    const { hold, pass } = holdAt();
    hold.answered("!touch RAN");
    pass(600);
    for (let repeat = 0; repeat < 200; repeat += 1) {
      expect(hold.holds("!touch RAN")).toBe(true);
      pass(33);
    }
    pass(TRUST_ENTER_REPEAT_MS);
    expect(hold.holds("!touch RAN")).toBe(false);
    pass(10);
    expect(hold.holds("!touch RAN")).toBe(false);
  });

  it("ends as soon as the text is edited, and never starts without kept text", () => {
    const { hold } = holdAt();
    hold.answered("list");
    expect(hold.holds("list the files")).toBe(false);
    expect(hold.holds("list")).toBe(false);
    hold.answered("  ");
    expect(hold.holds("  ")).toBe(false);
  });
});
