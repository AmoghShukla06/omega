// malformed --target JSON in deploymentCommand must name the file and never quote its content.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deploymentCommand, type DeploymentCommandIo } from "./deployment-command.js";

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

describe("deploymentCommand --target parse errors omit file excerpts", () => {
  it.each(CASES)("drops file content on %s while naming the target file", async (_label, content, forbidden) => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-no-excerpt-"));
    roots.push(root);
    const targetFile = path.join(root, "deployment-target.json");
    writeFileSync(targetFile, content);
    const io: DeploymentCommandIo = { stdout: { write: () => true } };

    let caught: unknown;
    try {
      await deploymentCommand(["check", "--target", targetFile], io);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = caught instanceof Error ? caught.message : String(caught);
    expect(message).toContain("deployment-target.json");
    for (const marker of forbidden) {
      expect(message).not.toContain(marker);
    }
  });
});
