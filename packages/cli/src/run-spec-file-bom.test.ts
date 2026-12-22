import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRunSpecJson } from "./run-spec-file.js";

// Windows editors save JSON with a UTF-8 byte order mark (Notepad's "UTF-8 with BOM", PowerShell 5's
// `Set-Content -Encoding UTF8`). JSON.parse rejects it at position 0, so a valid omega.agent.json failed with
// "is not valid JSON: invalid JSON syntax" (prod cli_crash 8dc978873cb95672 on win32).
describe("readRunSpecJson with a UTF-8 byte order mark", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-spec-bom-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads a spec that starts with a BOM and uses CRLF line ends", async () => {
    const specPath = path.join(dir, "omega.agent.json");
    const spec = {
      id: "support-desk",
      name: "Support desk",
      instructions: "Answer.",
      model: "echo",
    };
    writeFileSync(specPath, `\uFEFF${JSON.stringify(spec, null, 4).replace(/\n/g, "\r\n")}\r\n`);
    await expect(readRunSpecJson(specPath, "omega validate")).resolves.toEqual(spec);
  });

  it("still reports a spec that is not JSON after the BOM, naming the file without echoing it", async () => {
    const specPath = path.join(dir, "omega.agent.json");
    writeFileSync(specPath, "\uFEFF{ private-note: do not echo me");
    const failure = await readRunSpecJson(specPath, "omega validate").then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(failure).toMatch(
      /^omega validate: the agent spec .+omega\.agent\.json is not valid JSON: invalid JSON syntax/,
    );
    expect(failure).not.toContain("private-note");
  });

  it("does not strip a BOM-like character that is not at the start", async () => {
    const specPath = path.join(dir, "omega.agent.json");
    writeFileSync(
      specPath,
      JSON.stringify({ id: "a", name: "x\uFEFFy", instructions: "i", model: "echo" }),
    );
    await expect(readRunSpecJson(specPath)).resolves.toMatchObject({ name: "x\uFEFFy" });
  });
});
