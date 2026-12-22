// local-revision-mac.ts's key handling, hardened: the key-inside-the-project check on a case-insensitive filesystem (KF-1), the format
// OMEGA_LOCAL_DEPLOY_KEY and the key file take (KF-2), the key directory made 0700 as the words say (KF-3). Each case runs
// against a temporary project and Omega home with OMEGA_LOCAL_DEPLOY_KEY left out of the environment passed in unless the case is about
// that variable; nothing here touches ~/.omega. No Docker. No key value is ever printed.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localDeployKey, localDeployKeyFile, LocalDeployKeyRefused } from "./local-revision-mac.js";

const posix = process.platform !== "win32";
const KEY = randomBytes(32).toString("base64");

let temporary: string;
beforeEach(() => { temporary = mkdtempSync(path.join(tmpdir(), "omega-key-hardening-")); });
afterEach(() => { rmSync(temporary, { recursive: true, force: true }); });

describe("KF-1: the key-inside-the-project check on a case-insensitive filesystem", () => {
  /** A project at <temp>/Proj whose Omega home is <temp>/Proj/.omega with a valid key file in it; the project root is named in another case. */
  function keyInMixedCaseProject(): { readonly env: { readonly OMEGA_HOME: string }; readonly root: string } {
    const project = path.join(temporary, "Proj"), env = { OMEGA_HOME: path.join(project, ".omega") };
    mkdirSync(env.OMEGA_HOME, { recursive: true, mode: 0o700 });
    if (posix) chmodSync(env.OMEGA_HOME, 0o700);
    writeFileSync(localDeployKeyFile(env), `${KEY}\n`, { mode: 0o600 });
    return { env, root: path.join(temporary, "proj") };
  }

  it.each(["darwin", "win32"] as const)("on %s an OMEGA_HOME inside the project named in another case is refused", (platform) => {
    const { env, root } = keyInMixedCaseProject();
    expect(() => localDeployKey({ create: false, env, projectRoot: root, platform })).toThrow(/inside the project directory/);
    expect(() => localDeployKey({ create: true, env, projectRoot: root.toUpperCase(), platform })).toThrow(/inside the project directory/);
  });

  it.runIf(process.platform === "linux")("on linux the comparison stays case-sensitive: <temp>/Proj is not inside <temp>/proj", () => {
    const { env, root } = keyInMixedCaseProject();
    expect(localDeployKey({ create: false, env, projectRoot: root, platform: "linux" })).toHaveLength(32);
    // The same project named in its own case is still refused on linux.
    expect(() => localDeployKey({ create: false, env, projectRoot: path.join(temporary, "Proj"), platform: "linux" })).toThrow(/inside the project directory/);
  });

  it.runIf(posix)("compares real paths: an OMEGA_HOME reached through a link to the project, not yet made, is refused before the key is created there", () => {
    const project = path.join(temporary, "project"), link = path.join(temporary, "link");
    mkdirSync(project, { recursive: true });
    // A symlink to the project directory: the Omega home under it does not exist yet, so its own real path cannot be taken.
    symlinkSync(project, link);
    const env = { OMEGA_HOME: path.join(link, ".omega") };
    expect(() => localDeployKey({ create: true, env, projectRoot: project })).toThrow(/inside the project directory/);
    expect(existsSync(path.join(project, ".omega", "local-deploy.key"))).toBe(false);
  });
});

describe("KF-2: OMEGA_LOCAL_DEPLOY_KEY is base64 of at least 32 bytes (or 64 hex characters)", () => {
  const keyEnv = (value: string) => ({ OMEGA_LOCAL_DEPLOY_KEY: value });
  /** The refusal's message for `value`; it must name the variable and never hold the value. */
  function refusal(value: string): string {
    try { localDeployKey({ create: true, env: keyEnv(value) }); } catch (error) {
      expect(error).toBeInstanceOf(LocalDeployKeyRefused);
      return (error as Error).message;
    }
    throw new Error("the key was accepted");
  }

  it("32 and 48 random bytes as base64 (padded or not) or base64url are accepted, and the whole decoded key is the HMAC key", () => {
    for (const length of [32, 48, 64]) {
      const bytes = randomBytes(length);
      for (const value of [bytes.toString("base64"), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url"), `  ${bytes.toString("base64")}\n`]) {
        expect(() => localDeployKey({ create: true, env: keyEnv(value) })).not.toThrow();
        expect(localDeployKey({ create: true, env: keyEnv(value) })!.equals(bytes)).toBe(true);
      }
    }
  });

  it("64 hex characters are still 32 bytes (hex is read first)", () => {
    const bytes = randomBytes(32);
    expect(localDeployKey({ create: true, env: keyEnv(bytes.toString("hex")) })!.equals(bytes)).toBe(true);
    expect(localDeployKey({ create: true, env: keyEnv(bytes.toString("hex").toUpperCase()) })!.equals(bytes)).toBe(true);
  });

  it("31 bytes, a non-base64 string, whitespace inside, mixed alphabets, bad padding and a non-canonical encoding are refused, naming the variable and never the value", () => {
    const b48 = randomBytes(48).toString("base64"), b32 = randomBytes(32);
    const refused = [
      randomBytes(31).toString("base64"), randomBytes(31).toString("base64url"), randomBytes(16).toString("hex"), "not a key!!".repeat(5),
      `${b48.slice(0, 32)} ${b48.slice(32)}`, `${b48.slice(0, 32)}\n${b48.slice(32)}`,
      // '+' and '_' from different alphabets in one value.
      `+_${b48.slice(2)}`,
      `${b32.toString("base64").replace(/=+$/, "")}==`, `${b32.toString("base64")}=`, `=${b48}`,
      // 43 characters whose last one carries bits a 32-byte key cannot have: decodes, but does not re-encode to itself.
      `${b32.toString("base64").slice(0, 42)}${b32.toString("base64")[42] === "B" ? "C" : "B"}`,
      "a".repeat(63), "-".repeat(10)
    ];
    for (const value of refused) {
      const message = refusal(value);
      expect(message).toContain("OMEGA_LOCAL_DEPLOY_KEY");
      expect(message).toMatch(/base64 of at least 32 bytes/);
      expect(message).toMatch(/64 hex characters/);
      expect(message).not.toContain(value.trim());
    }
  });

  it.runIf(posix)("the key file takes the same format: a 48-byte base64 key file is used whole, a 31-byte one is refused without its value in the message", () => {
    const home = path.join(temporary, "home", ".omega"), env = { OMEGA_HOME: home }, file = localDeployKeyFile(env), bytes = randomBytes(48);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    writeFileSync(file, `${bytes.toString("base64")}\n`, { mode: 0o600 });
    expect(() => localDeployKey({ create: false, env })).not.toThrow();
    expect(localDeployKey({ create: false, env })!.equals(bytes)).toBe(true);
    const short = randomBytes(31).toString("base64");
    writeFileSync(file, `${short}\n`, { mode: 0o600 });
    expect(() => localDeployKey({ create: false, env })).toThrow(/base64 of at least 32 bytes/);
    try { localDeployKey({ create: false, env }); } catch (error) { expect((error as Error).message).not.toContain(short); }
  });
});

// POSIX modes only: on Windows no file or directory permission (ACL) check is done, and these modes mean nothing there.
describe.runIf(posix)("KF-3: the key is made at mode 0600 inside a 0700 directory, even when the Omega home already exists", () => {
  let home: string;
  let env: { readonly OMEGA_HOME: string };
  beforeEach(() => { home = path.join(temporary, "home", ".omega"); env = { OMEGA_HOME: home }; });
  const mode = (target: string): number => statSync(target).mode & 0o777;

  it.each([["0755", 0o755], ["0750", 0o750], ["0705", 0o705], ["0711", 0o711]] as const)("an existing %s Omega home this user owns becomes 0700 when the key is created, and the key file is 0600", (_label, initial) => {
    mkdirSync(home, { recursive: true });
    chmodSync(home, initial);
    const key = localDeployKey({ create: true, env });
    expect(key).toHaveLength(32);
    expect(mode(home)).toBe(0o700);
    expect(mode(localDeployKeyFile(env))).toBe(0o600);
    expect(readdirSync(home)).toEqual(["local-deploy.key"]);
    expect(localDeployKey({ create: false, env })!.equals(key!)).toBe(true);
  });

  it("an existing key in a 0755 Omega home this user owns is read, and the directory is made 0700 first", () => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    writeFileSync(localDeployKeyFile(env), `${KEY}\n`, { mode: 0o600 });
    chmodSync(home, 0o755);
    expect(localDeployKey({ create: false, env })!.toString("base64")).toBe(KEY);
    expect(mode(home)).toBe(0o700);
    expect(mode(localDeployKeyFile(env))).toBe(0o600);
  });

  it.each([["0775", 0o775], ["0730", 0o730]] as const)("a %s Omega home (group-writable under default tighten mode) is tightened to 0700 before creating or reading the key", (_label, initial) => {
    mkdirSync(home, { recursive: true });
    chmodSync(home, initial);
    const created = localDeployKey({ create: true, env });
    expect(created).toBeInstanceOf(Buffer);
    expect(mode(home)).toBe(0o700);
    expect(mode(localDeployKeyFile(env))).toBe(0o600);
    chmodSync(home, initial);
    expect(localDeployKey({ create: false, env })!.equals(created!)).toBe(true);
    expect(mode(home)).toBe(0o700);
  });

  it.each([["0777", 0o777], ["0757", 0o757], ["0703", 0o703]] as const)("a %s Omega home (others can write it) is refused: no key is made there, and an existing one is not read", (_label, initial) => {
    mkdirSync(home, { recursive: true });
    chmodSync(home, initial);
    expect(() => localDeployKey({ create: true, env })).toThrow(/writable by other users/);
    expect(existsSync(localDeployKeyFile(env))).toBe(false);
    // The refusal changes nothing: a directory another user could already have written into is not quietly made private.
    expect(mode(home)).toBe(initial);
    chmodSync(home, 0o700);
    writeFileSync(localDeployKeyFile(env), `${KEY}\n`, { mode: 0o600 });
    chmodSync(home, initial);
    expect(() => localDeployKey({ create: false, env })).toThrow(/writable by other users/);
    expect(mode(home)).toBe(initial);
    chmodSync(home, 0o700);
  });
});
