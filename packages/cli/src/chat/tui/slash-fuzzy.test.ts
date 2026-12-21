import { describe, expect, it } from "vitest";
import {
  fuzzyMatch,
  isWordStart,
  prefixPositions,
  recencyOf,
  slashRecency,
} from "./slash-fuzzy.js";

describe("fuzzyMatch — anchored, in-order, best alignment with positions", () => {
  it("finds abbreviations from a word start and returns the matched positions", () => {
    expect(fuzzyMatch("mdl", "model")?.positions).toEqual([0, 2, 4]);
    expect(fuzzyMatch("cr", "code-review")?.positions).toEqual([0, 5]);
    expect(fuzzyMatch("opus", "claude-opus-5")?.positions).toEqual([7, 8, 9, 10]);
    expect(fuzzyMatch("gpt5", "gpt-5.2")?.positions).toEqual([0, 1, 2, 4]);
  });

  it("requires the first character on a word start, so a stray letter run does not match", () => {
    expect(fuzzyMatch("el", "model")).toBeUndefined();
    expect(fuzzyMatch("odel", "model")).toBeUndefined();
    expect(fuzzyMatch("rev", "code-review")?.positions).toEqual([5, 6, 7]);
  });

  it("is case-insensitive and rejects out-of-order letters (typos belong to the did-you-mean card)", () => {
    expect(fuzzyMatch("MDL", "Model")?.positions).toEqual([0, 2, 4]);
    expect(fuzzyMatch("hlep", "help")).toBeUndefined();
    expect(fuzzyMatch("toolong", "tool")).toBeUndefined();
  });

  it("prefers word starts and consecutive runs over the first occurrence", () => {
    // `s` then `m`: the word start of `mode` beats the `m` buried earlier in `summary-mode`.
    expect(fuzzyMatch("sm", "summary-mode")?.positions).toEqual([0, 8]);
    // A consecutive run scores above the same letters spread out.
    const tight = fuzzyMatch("mod", "mode")!;
    const loose = fuzzyMatch("mod", "my-own-door")!;
    expect(tight.score).toBeGreaterThan(loose.score);
  });

  it("ranks a shorter target first on an otherwise equal match", () => {
    expect(fuzzyMatch("mod", "mode")!.score).toBeGreaterThan(fuzzyMatch("mod", "models")!.score);
  });

  it("matches everything with no positions for an empty query", () => {
    expect(fuzzyMatch("", "anything")).toEqual({ score: 0, positions: [] });
  });

  it("treats separators and the start of a digit run as word starts", () => {
    expect(isWordStart("gpt-5", 4)).toBe(true);
    expect(isWordStart("gpt5", 3)).toBe(true);
    expect(isWordStart("gpt55", 4)).toBe(false);
    expect(isWordStart("a/b", 2)).toBe(true);
  });

  it("prefixPositions marks a plain prefix, optionally after an offset", () => {
    expect(prefixPositions(3, 1)).toEqual([1, 2, 3]);
    expect(prefixPositions(0)).toEqual([]);
  });
});

describe("slashRecency — recent use read from the composer history", () => {
  it("weighs recent runs above older ones and counts repeats", () => {
    const recency = slashRecency([
      "/help",
      "fix the bug",
      "/model gpt-5",
      "/status",
      "/model",
      "hello",
    ]);
    expect(recency.get("/model")!).toBeGreaterThan(recency.get("/status")!);
    expect(recency.get("/status")!).toBeGreaterThan(recency.get("/help")!);
    expect(recency.has("fix")).toBe(false);
  });

  it("is empty for a history without slash commands, so the catalog order stands", () => {
    expect(slashRecency(["hello", "world"]).size).toBe(0);
    expect(slashRecency([]).size).toBe(0);
  });

  it("credits a command for runs under any of its aliases", () => {
    const recency = slashRecency(["/models", "/models"]);
    expect(recencyOf(recency, { name: "/model", aliases: ["/models"] })).toBeGreaterThan(0);
    expect(recencyOf(recency, { name: "/help" })).toBe(0);
    expect(recencyOf(undefined, { name: "/model" })).toBe(0);
  });
});
