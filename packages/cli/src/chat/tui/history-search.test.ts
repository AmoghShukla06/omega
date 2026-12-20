import { describe, expect, it } from "vitest";
import { historySearchAction, historySearchHint, historySearchMatch } from "./history-search.js";

const history = ["fix the tests", "hello world", "help me fix lint"] as const;

const key = (partial: Record<string, boolean> = {}) => ({
  return: false,
  escape: false,
  ctrl: false,
  meta: false,
  backspace: false,
  delete: false,
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  tab: false,
  shift: false,
  ...partial
});

describe("historySearchMatch (I7)", () => {
  it("matches newest-first, case-insensitively", () => {
    expect(historySearchMatch(history, { query: "FIX", skip: 0 })).toBe("help me fix lint");
    expect(historySearchMatch(history, { query: "fix", skip: 1 })).toBe("fix the tests");
  });

  it("empty query matches the newest entry (readline parity)", () => {
    expect(historySearchMatch(history, { query: "", skip: 0 })).toBe("help me fix lint");
  });

  it("returns undefined past the last match", () => {
    expect(historySearchMatch(history, { query: "fix", skip: 2 })).toBeUndefined();
    expect(historySearchMatch(history, { query: "nope", skip: 0 })).toBeUndefined();
  });
});

describe("historySearchAction (I7)", () => {
  it("printable chars extend the query and restart at the newest match", () => {
    const a = historySearchAction({ query: "f", skip: 1 }, "i", key(), history);
    expect(a).toEqual({ kind: "update", state: { query: "fi", skip: 0 } });
  });

  it("Ctrl-R steps to the next-older match and clamps at the oldest", () => {
    const step = historySearchAction({ query: "fix", skip: 0 }, "r", key({ ctrl: true }), history);
    expect(step).toEqual({ kind: "update", state: { query: "fix", skip: 1 } });
    const clamped = historySearchAction({ query: "fix", skip: 1 }, "r", key({ ctrl: true }), history);
    expect(clamped).toEqual({ kind: "none" });
  });

  it("Ctrl-D deletes the selected newest-first match", () => {
    expect(historySearchAction({ query: "hello", skip: 0 }, "d", key({ ctrl: true }), history))
      .toEqual({ kind: "delete", index: 1, value: "hello world" });
  });

  it("Enter accepts the match; falls back to the raw query when nothing matches", () => {
    expect(historySearchAction({ query: "hello", skip: 0 }, "", key({ return: true }), history))
      .toEqual({ kind: "accept", value: "hello world" });
    expect(historySearchAction({ query: "zzz", skip: 0 }, "", key({ return: true }), history))
      .toEqual({ kind: "accept", value: "zzz" });
  });

  it("Esc and Ctrl-G cancel; backspace on an empty query cancels too", () => {
    expect(historySearchAction({ query: "x", skip: 0 }, "", key({ escape: true }), history)).toEqual({ kind: "cancel" });
    expect(historySearchAction({ query: "x", skip: 0 }, "g", key({ ctrl: true }), history)).toEqual({ kind: "cancel" });
    expect(historySearchAction({ query: "", skip: 0 }, "", key({ backspace: true }), history)).toEqual({ kind: "cancel" });
  });

  it("backspace shrinks the query and resets the skip", () => {
    expect(historySearchAction({ query: "fix", skip: 2 }, "", key({ backspace: true }), history))
      .toEqual({ kind: "update", state: { query: "fi", skip: 0 } });
  });
});

describe("historySearchHint (I7)", () => {
  it("renders the readline-style row with the current match", () => {
    expect(historySearchHint(history, { query: "hello", skip: 0 })).toBe("(reverse-i-search)`hello`: hello world");
  });

  it("says no match and flattens newlines", () => {
    expect(historySearchHint(history, { query: "zzz", skip: 0 })).toBe("(reverse-i-search)`zzz`: no match");
    expect(historySearchHint(["a\nb"], { query: "a", skip: 0 })).toBe("(reverse-i-search)`a`: a⏎b");
  });
});
