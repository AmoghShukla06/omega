import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readPrivateFile, writePrivateFileAtomic } from "./private-file-write.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The real Windows PowerShell and DPAPI, unmocked: runs on the windows-latest CI job.
describe.runIf(process.platform === "win32")("private files on Windows", () => {
  it("protects a secret with DPAPI and reads it back", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-dpapi-"));
    dirs.push(dir);
    const file = path.join(dir, "secret.json");
    const secret = `round-trip-${process.pid}-${Date.now()}`;
    writePrivateFileAtomic(file, secret);
    expect(readFileSync(file).includes(Buffer.from(secret))).toBe(false);
    expect(readPrivateFile(file)).toBe(secret);
  });
});
