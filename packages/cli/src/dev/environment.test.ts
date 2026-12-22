import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectStudioKey, STUDIO_KEY_FILE } from "./dev-key.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function root() {
  const value = mkdtempSync(path.join(tmpdir(), "ref2203-es-"));
  roots.push(value);
  return value;
}

describe("studio key: a key set in OMEGA_STUDIO_TOKEN", () => {
  it("ES01", () => {
    const project = root();
    const token = randomBytes(32).toString("base64url");
    vi.stubEnv("OMEGA_STUDIO_TOKEN", token);
    const key = projectStudioKey(project);
    expect(key.key === token, "ES01 environment key selected").toBe(true);
    expect(!existsSync(path.join(project, STUDIO_KEY_FILE)), "ES01 no key persisted").toBe(true);
  });
  it("ES02", () => {
    const project = root();
    vi.stubEnv("OMEGA_STUDIO_TOKEN", undefined);
    const original = projectStudioKey(project);
    const before = readFileSync(original.file, "utf8");
    vi.stubEnv("OMEGA_STUDIO_TOKEN", randomBytes(32).toString("base64url"));
    projectStudioKey(project);
    expect(readFileSync(original.file, "utf8") === before, "ES02 existing key unchanged").toBe(
      true,
    );
    vi.stubEnv("OMEGA_STUDIO_TOKEN", undefined);
    expect(projectStudioKey(project).key === original.key, "ES02 disk route still works").toBe(
      true,
    );
    expect(
      projectStudioKey(project, { rotate: true }).key !== original.key,
      "ES02 authorized rotation works",
    ).toBe(true);
  });
  it("ES03", () => {
    const project = root();
    vi.stubEnv("OMEGA_STUDIO_TOKEN", "");
    let refused = false;
    try {
      projectStudioKey(project);
    } catch {
      refused = true;
    }
    expect(
      refused && !existsSync(path.join(project, STUDIO_KEY_FILE)),
      "ES03 invalid env refuses without fallback write",
    ).toBe(true);
  });
});
