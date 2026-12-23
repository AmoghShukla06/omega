import { describe, expect, it } from "vitest";
import { startsRun } from "./front-server.js";
import { servePresetDecider, withoutTrailingSlashes } from "./preset-decision.js";

/** Runs `work` and expects it to take less time than reading `text` one character at a time, `passes` times over. */
function costsLessThanReading(text: string, passes: number, work: () => unknown): void {
  let seen = 0;
  const readFrom = performance.now();
  for (let pass = 0; pass < passes; pass += 1)
    for (let at = 0; at < text.length; at += 1) seen += text.charCodeAt(at);
  const reading = performance.now() - readFrom;
  expect(seen).toBeGreaterThan(0);
  const workFrom = performance.now();
  work();
  expect(performance.now() - workFrom).toBeLessThan(reading);
}

const decide = servePresetDecider({
  defaultEntryId: () => "main",
  defaultPresetOf: () => null,
  threadEntryOf: () => undefined,
  runOf: async () => undefined,
});

describe("a request path with slashes at its end", () => {
  it("names the same operation as the path without them", async () => {
    for (const path of ["/studio/v1/runs", "/studio/v1/runs/", "/studio/v1/runs///"]) {
      expect(startsRun("POST", path)).toBe(true);
      expect(await decide(undefined, undefined, "POST", path, "{}")).toBe(
        '[{"id":null,"readable":true}]',
      );
    }
    expect(startsRun("POST", "//studio/v1/runs")).toBe(false);
    expect(startsRun("GET", "/studio/v1/runs/")).toBe(false);
  });

  it("keeps the slashes that are not at the end, and one when there is nothing else", () => {
    expect(["", "/", "///", "/a//b//", "/a/b"].map(withoutTrailingSlashes)).toEqual([
      "/",
      "/",
      "/",
      "/a//b",
      "/a/b",
    ]);
  });

  it("is read in step with its length", async () => {
    const path = `${"/".repeat(200_000)}x`;
    costsLessThanReading(path, 500, () => expect(startsRun("POST", path)).toBe(false));
    let decided: Promise<string | undefined> | undefined;
    costsLessThanReading(path, 500, () => {
      decided = decide(undefined, undefined, "POST", path, "{}");
    });
    expect(await decided).toBeUndefined();
  });
});
