// `omega deploy --dry-run` reads UTF-16 text as text, as the bundle scan does: a key in a UTF-16 file is found, inline and in
// the chunked scan of a large file. The key is a fake built at run time.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDeployPreflight } from "./deploy-preflight.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scan(bytes: Buffer): readonly string[] {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-preflight-utf16-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "omega.studio.json"), "{}");
  writeFileSync(path.join(dir, "keys.txt"), bytes);
  return runDeployPreflight({ projectDir: dir, mode: "dry-run" })
    .secretScan.findings.filter((item) => item.location === "keys.txt")
    .map((item) => item.ruleId);
}

describe("deploy preflight UTF-16 text", () => {
  const text = `aws_access_key_id = ${"AKIA" + "Q".repeat(16)}\n`;
  it.each([
    ["UTF-16LE", (value: string) => Buffer.from(value, "utf16le")],
    ["UTF-16BE", (value: string) => Buffer.from(value, "utf16le").swap16()],
  ])("finds a key in %s text, small or chunked", (_name, encode) => {
    expect(scan(encode(text))).toContain("provider_api_key");
    expect(scan(encode(" ".repeat(300 * 1024) + text))).toContain("provider_api_key");
  });

  it("still leaves binary data unscanned", () => {
    expect(
      scan(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0]),
      ),
    ).toEqual([]);
  });
});
