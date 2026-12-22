// malformed deployment.json in readLocalRecord must name the file and never quote its content.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalDeployError, readLocalRecord, recordDirectory } from "./local-record.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const CASES: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  // V8 quotes the whole source when it is under 21 characters, else about 10 characters either side of the error: each marker sits
  // inside that window, so the old message did carry it (reviewer finding on the first cases, whose markers sat outside it).
  ["short whole-source file", '{"a":mk-1286x}', ["mk-1286x"]],
  // V8 quotes source text only for an unexpected token where a VALUE is expected; the two long cases keep the bad token there.
  ["marker as the bad value", '{"pad":"aaaaaaaaaaaaaaaaaaaaaaaaaaaa","t":sk-86ab}', ["sk-86ab"]],
  ["marker just before the bad value", '{"pad":"aaaaaaaaaaaaaaaaaaaaaaaa","tk-77cd":!}', ["tk-77cd"]]
];

describe("readLocalRecord parse errors omit file excerpts", () => {
  it.each(CASES)("drops file content on %s while naming deployment.json", (_label, content, forbidden) => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-no-excerpt-"));
    roots.push(root);
    const dir = recordDirectory(root, "demo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "deployment.json"), content);

    let caught: unknown;
    try {
      readLocalRecord(root, "demo");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LocalDeployError);
    const message = caught instanceof Error ? caught.message : String(caught);
    expect(message).toContain("deployment.json");
    for (const marker of forbidden) {
      expect(message).not.toContain(marker);
    }
  });
});
