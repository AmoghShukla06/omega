import { chmod, chown, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownField, regExpTest } from "./own-fields.js";

// Dynamic feature detection keeps the RED phase an assertion failure, not an import failure.
type Reader = (path: string, options: { profileHomes: readonly { home: string; active: boolean; isDefault?: boolean }[] }) => Promise<string>;
// Loaded once while the file is collected, not inside each test: the reader's import graph reaches @omega/core,
// whose cold transform alone outlasts a test's timeout when this file runs by itself.
const readerModule: unknown = await import("./profile-token-file.js").catch(() => ({}));
async function reader(): Promise<Reader> {
  const loaded = readerModule;
  const read = loaded !== null && typeof loaded === "object" && Object.hasOwn(loaded, "readProfileTokenFile")
    ? ownField(loaded, "readProfileTokenFile") : undefined;
  expect(typeof read, "readProfileTokenFile must be implemented").toBe("function");
  return read as Reader;
}
const dirs: string[] = [];
const token = "fixture-profile-token-0123456789";
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function fixture() {
  const root = resolve("../../.omega/tests/profile-token-file");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  const base = join(dir, "home"), active = join(base, "profiles", "active"), other = join(base, "profiles", "other");
  await mkdir(active, { recursive: true }); await mkdir(other, { recursive: true });
  const file = join(active, "token"); await writeFile(file, token, { mode: 0o600 });
  const profileHomes = [{ home: base, active: false, isDefault: true }, { home: active, active: true }, { home: other, active: false }];
  return { dir, base, active, other, file, profileHomes };
}
async function refused(file: string, profileHomes: Parameters<Reader>[1]["profileHomes"], rule: string) {
  const read = await reader();
  let caught: unknown;
  try { await read(file, { profileHomes }); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  const message = (caught as Error).message;
  expect(message.toLowerCase().includes(rule)).toBe(true);
  expect(message.includes(file) || message.includes(token)).toBe(false);
  expect(regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, message)).toBe(false);
  return message;
}

describe("profile token file T1 reader", () => {
  it("accepts the active home under the default home and preserves bytes for grammar validation", async () => {
    const f = await fixture(); await writeFile(f.file, ` ${token}\n`);
    expect(await (await reader())(f.file, { profileHomes: f.profileHomes })).toBe(` ${token}\n`);
  });
  it("allows a private token outside all profile homes", async () => {
    const f = await fixture(), file = join(f.dir, "external"); await writeFile(file, token, { mode: 0o600 });
    expect(await (await reader())(file, { profileHomes: f.profileHomes })).toBe(token);
  });
  it("refuses a symlink before reading its target", async () => {
    const f = await fixture(), link = join(f.active, "link"); await symlink(f.file, link);
    await refused(link, f.profileHomes, "symlink");
  });
  it("refuses a multiply linked private file with a fixed rule even outside every profile home", async () => {
    const f = await fixture(), read = await reader();
    const outside = join(f.dir, "external-private-file");
    await link(f.file, outside);
    const first = await refused(outside, f.profileHomes, "link");
    const second = await refused(f.file, f.profileHomes, "link");
    expect(first === second).toBe(true);
    await rm(outside);
    expect((await read(f.file, { profileHomes: f.profileHomes })) === token).toBe(true);
  });
  it("refuses a directory", async () => { const f = await fixture(); await refused(f.active, f.profileHomes, "regular file"); });
  it.each([0o644, 0o610, 0o601])("refuses group or other permission bits (%i)", async (mode) => {
    const f = await fixture(); await chmod(f.file, mode); await refused(f.file, f.profileHomes, "permission");
  });
  it("accepts Windows file metadata without applying POSIX permission bits", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const f = await fixture(); await chmod(f.file, 0o644);
    try {
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
      expect(await (await reader())(f.file, { profileHomes: f.profileHomes })).toBe(token);
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
  });
  it("refuses a different UID (skips explicitly if chown is unavailable)", async (context) => {
    const f = await fixture();
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      context.skip(true, "Changing a fixture to another UID requires root on this platform."); return;
    }
    try { await chown(f.file, 65534, 65534); } catch (error) {
      const code = error !== null && typeof error === "object" && Object.hasOwn(error, "code") ? ownField(error, "code") : undefined;
      if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(String(code))) {
        context.skip(true, "The platform or container does not permit changing fixture ownership."); return;
      }
      throw error;
    }
    await refused(f.file, f.profileHomes, "owner");
  });
  it("refuses another named profile's namespace", async () => {
    const f = await fixture(), file = join(f.other, "token"); await writeFile(file, token, { mode: 0o600 });
    await refused(file, f.profileHomes, "another profile");
  });
  it("refuses the default profile's credentials", async () => {
    const f = await fixture(), file = join(f.base, "token"); await writeFile(file, token, { mode: 0o600 });
    await refused(file, f.profileHomes, "another profile");
  });
  it("refuses an ancestor symlink into another profile", async () => {
    const f = await fixture(), alias = join(f.dir, "alias"); await symlink(f.other, alias);
    await writeFile(join(f.other, "token"), token, { mode: 0o600 });
    await refused(join(alias, "token"), f.profileHomes, "another profile");
  });
  it("refuses a canonical home alias even when its lexical path is outside the home", async () => {
    const f = await fixture(), outside = join(f.dir, "outside"), alias = join(f.dir, "other-home");
    await mkdir(outside); await symlink(outside, alias);
    const file = join(outside, "token"); await writeFile(file, token, { mode: 0o600 });
    await refused(file, [...f.profileHomes, { home: alias, active: false }], "another profile");
  });
  it("refuses an active home aliased inside another named profile", async () => {
    const f = await fixture(), nested = join(f.other, "nested"), alias = join(f.dir, "active-alias");
    await mkdir(nested); await symlink(nested, alias);
    const file = join(alias, "token"); await writeFile(file, token, { mode: 0o600 });
    await refused(file, [
      { home: alias, active: true }, { home: f.other, active: false }
    ], "another profile");
  });
  it("does not confuse a home path prefix with containment", async () => {
    const f = await fixture(), sibling = `${f.other}-suffix`; await mkdir(sibling);
    const file = join(sibling, "token"); await writeFile(file, token, { mode: 0o600 });
    expect(await (await reader())(file, { profileHomes: [{ home: f.other, active: false }] })).toBe(token);
  });
  it("refuses equal canonical active and inactive home aliases", async () => {
    const f = await fixture(), alias = join(f.dir, "alias"); await symlink(f.active, alias);
    await refused(f.file, [...f.profileHomes, { home: alias, active: false }], "another profile");
  });
  it("accepts exactly 4 KiB but refuses an extra byte without truncating", async () => {
    const f = await fixture(); await writeFile(f.file, "x".repeat(4096));
    expect(await (await reader())(f.file, { profileHomes: f.profileHomes })).toHaveLength(4096);
    await writeFile(f.file, "x".repeat(4097)); await refused(f.file, f.profileHomes, "4 kib");
  });
  it("counts bytes rather than Unicode characters", async () => {
    const f = await fixture(); await writeFile(f.file, "é".repeat(2049)); await refused(f.file, f.profileHomes, "4 kib");
  });
  it("does not leak a missing path or terminal controls in filesystem refusals", async () => {
    const f = await fixture(); await refused(join(f.active, "missing\u001b"), f.profileHomes, "read");
  });
});
