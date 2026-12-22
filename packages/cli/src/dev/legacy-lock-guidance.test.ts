import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireStudioExportLock } from "./studio-export-lock.js";
import { writeStudioTokenFile } from "./token-file.js";
import { studioDevHelp } from "./dev-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-lg3-"));
  roots.push(root);
  const file = path.join(root, "export");
  return { root, file, lock: `${file}.lock` };
}

describe("studio export lock: guidance for a legacy lock file", () => {
  it("LG3-01", () => {
    const f = fixture();
    writeFileSync(f.lock, "", { flag: "wx", mode: 0o600 });
    let typed = false;
    let guided = false;
    try {
      acquireStudioExportLock(f.lock);
    } catch (error) {
      typed =
        error instanceof Error &&
        error.name === "LegacyStudioExportLockError" &&
        (error as NodeJS.ErrnoException).code === "ELEGACYEXPORTLOCK";
      guided =
        error instanceof Error &&
        error.message.includes(f.lock) &&
        error.message.includes("confirm no omega dev publisher is running") &&
        error.message.includes("then remove") &&
        error.message.includes("another --token-file");
    }
    expect(
      typed && guided && existsSync(f.lock),
      "LG3 anonymous sidecar has typed actionable guidance and is never automatically reclaimed",
    ).toBe(true);
  });

  it("LG3-02", () => {
    const f = fixture();
    const value = randomUUID();
    const cleanup = writeStudioTokenFile(f.file, value);
    writeFileSync(f.lock, "", { flag: "wx", mode: 0o600 });
    let safe = true;
    try {
      cleanup();
    } catch {
      safe = false;
    }
    expect(
      safe && readFileSync(f.file, "utf8").trim() === value && existsSync(f.lock),
      "LG3 legacy refusal leaves shutdown and foreign state intact",
    ).toBe(true);
    const other = path.join(f.root, "other");
    const otherCleanup = writeStudioTokenFile(other, randomUUID());
    otherCleanup();
    expect(
      !existsSync(other) && existsSync(f.lock),
      "LG3 alternate export path works without disturbing the unidentified lock",
    ).toBe(true);
    // Only this fixture's sidecar is removed, after the test confirms it has no publisher.
    unlinkSync(f.lock);
    const nextCleanup = writeStudioTokenFile(f.file, randomUUID());
    nextCleanup();
    expect(
      !existsSync(f.file) && !existsSync(f.lock),
      "LG3 owner-confirmed manual sidecar recovery restores the original path",
    ).toBe(true);
  });

  it("LG3-03", () => {
    const help = studioDevHelp();
    expect(
      help.includes("<token-file>.lock") &&
        help.includes("confirm no omega dev publisher is running") &&
        help.includes("then remove") &&
        help.includes("another --token-file"),
      "LG3 help describes the legacy sidecar and both safe recovery routes",
    ).toBe(true);
    expect(
      help.includes("boot") && help.includes("start identity"),
      "LG3 help explains refusal when process identity cannot be verified",
    ).toBe(true);
  });
});
