import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { projectStudioKey, STUDIO_KEY_FILE } from "./dev-key.js";

it("replaces a malformed kept key despite replaced RegExp.test and exec methods", () => {
  const root = mkdtempSync(path.join(tmpdir(), "studio-key-own-"));
  mkdirSync(path.join(root, ".omega"));
  writeFileSync(path.join(root, STUDIO_KEY_FILE), "not-a-valid-key", { mode: 0o600 });
  const originalTest = RegExp.prototype.test;
  const originalExec = RegExp.prototype.exec;
  const test = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, value: string) {
    return this.source.includes("{43}") ? true : originalTest.call(this, value);
  });
  const exec = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, value: string) {
    return this.source.includes("{43}") ? ["forged"] as RegExpExecArray : originalExec.call(this, value);
  });
  let result: ReturnType<typeof projectStudioKey>;
  try { result = projectStudioKey(root); }
  finally { exec.mockRestore(); test.mockRestore(); }
  try {
    expect(result!.origin).toBe("new");
    expect(result!.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readFileSync(path.join(root, STUDIO_KEY_FILE), "utf8").trim()).toBe(result!.key);
    expect(projectStudioKey(root)).toMatchObject({ key: result!.key, origin: "kept" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("keeps a valid Studio key when Windows reports shared POSIX mode bits", () => {
  const root = mkdtempSync(path.join(tmpdir(), "studio-key-win32-"));
  const file = path.join(root, STUDIO_KEY_FILE);
  const key = "a".repeat(43);
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    mkdirSync(path.dirname(file));
    writeFileSync(file, `${key}\n`, { mode: 0o644 });
    chmodSync(file, 0o644);
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    expect(projectStudioKey(root)).toMatchObject({ key, origin: "kept" });
  } finally {
    Object.defineProperty(process, "platform", platformDescriptor);
    rmSync(root, { recursive: true, force: true });
  }
});
