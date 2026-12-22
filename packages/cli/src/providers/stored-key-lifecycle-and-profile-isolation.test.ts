import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OmegaProviderStore } from "./provider-store.js";
import {
  InvalidOmegaProfileError,
  OmegaConnectStore,
  connectHomeDir,
  profileHomeDir,
  validateOmegaProfileEnv,
} from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { createProfile, resolveActiveProfileName, setActiveProfile } from "../chat/profiles.js";
import {
  clearGatewayAuth,
  loadGatewayAuth,
  resolveGatewayAuthPath,
  saveGatewayAuth,
} from "../gateway-auth-store.js";
import { ensureOmegaUserDataMigrated, scrubConnectBackups } from "../user-data-migration.js";
import { providersRegistryCommand } from "../models-registry-command.js";
import { authCommand } from "../auth-command.js";

describe("stored key lifecycle, lock recovery, and profile isolation", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-signin-pra-"));
    env = { ...process.env, OMEGA_HOME: path.join(root, "home") };
    delete env.OMEGA_PROFILE;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("never leaves removed or replaced secrets readable in providers.json.bak", async () => {
    const store = new OmegaProviderStore({ env });
    const secretA = "sk-provider-removed-secret-AAAA111122223333";
    const secretB = "sk-provider-replaced-secret-BBBB444455556666";
    const a = await store.addAccount({
      providerId: "openai",
      label: "First",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(secretA, "test") },
    });
    await store.addAccount({
      providerId: "openai",
      label: "Second",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(secretB, "test") },
    });
    expect(await store.removeAccount(a.id)).toBe(true);

    const bakPath = `${store.file}.bak`;
    if (existsSync(bakPath)) {
      const bak = readFileSync(bakPath, "utf8");
      expect(bak).not.toContain(secretA);
      expect(bak).not.toContain(secretB);
    }
    expect(readFileSync(store.file, "utf8")).not.toContain(secretA);
  });

  it("reclaims stale providers.json.lock from a dead PID or old lockfile and names path on error", async () => {
    const store = new OmegaProviderStore({ env });
    mkdirSync(store.dir, { recursive: true, mode: 0o700 });
    const lockPath = `${store.file}.lock`;
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999999, createdAt: "2020-01-01T00:00:00.000Z" }),
      { mode: 0o600 }
    );
    const created = await store.addAccount({
      providerId: "openai",
      label: "After dead pid",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("sk-after-dead-pid-1234567890", "test") },
    });
    expect(created.id).toBeTruthy();
    expect(existsSync(lockPath)).toBe(false);

    // Legacy empty lockfile older than threshold is also reclaimed.
    writeFileSync(lockPath, "", { mode: 0o600 });
    const oldDate = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldDate, oldDate);
    expect(await store.removeAccount(created.id)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reports the file path when providers.json contains invalid JSON", async () => {
    const store = new OmegaProviderStore({ env });
    mkdirSync(store.dir, { recursive: true, mode: 0o700 });
    writeFileSync(store.file, "{not-valid-json", { mode: 0o600 });
    await expect(store.list()).rejects.toThrow(store.file);
  });

  it("refuses invalid OMEGA_PROFILE instead of silently falling back to default", () => {
    const badEnv = { ...env, OMEGA_PROFILE: "../../etc" };
    expect(() => validateOmegaProfileEnv(badEnv)).toThrow(InvalidOmegaProfileError);
    expect(() => connectHomeDir(badEnv)).toThrow(/OMEGA_PROFILE/);
    expect(() => profileHomeDir(env.OMEGA_HOME!, "../escape")).toThrow(/OMEGA_PROFILE/);
    expect(() => resolveActiveProfileName(badEnv)).toThrow(/OMEGA_PROFILE/);
  });

  it("honors persisted active profile from omega profiles use in connectHomeDir and gateway auth", async () => {
    createProfile({ name: "work", env });
    setActiveProfile(env, "work");

    const workHome = path.join(env.OMEGA_HOME!, "profiles", "work");
    expect(connectHomeDir(env)).toBe(workHome);
    expect(resolveGatewayAuthPath(env)).toBe(path.join(workHome, "auth.json"));

    // Explicit OMEGA_PROFILE overrides persisted pointer, and logging out in one profile keeps default intact.
    const defaultEnv = { ...env, OMEGA_PROFILE: "default" };
    const workEnv = { ...env, OMEGA_PROFILE: "work" };
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.test",
        authMode: "api_key",
        accessToken: "default-gw-token-123",
        user: { id: "u1", email: "def@example.com", name: "Def" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      defaultEnv
    );
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.test",
        authMode: "api_key",
        accessToken: "work-gw-token-456",
        user: { id: "u2", email: "work@example.com", name: "Work" },
        org: { id: "o2", name: "WorkOrg", plan: "pro" },
      },
      workEnv
    );

    expect(clearGatewayAuth(workEnv)).toBe(true);
    expect(loadGatewayAuth(workEnv)).toBeUndefined();
    expect(loadGatewayAuth(defaultEnv)?.accessToken).toBe("default-gw-token-123");
  });

  it("scrubs pre-upgrade connect.json backups when logging out", async () => {
    const omegaHome = env.OMEGA_HOME!;
    mkdirSync(omegaHome, { recursive: true, mode: 0o700 });
    const secret = "sk-legacy-backup-secret-XYZ987654321";
    writeFileSync(
      path.join(omegaHome, "connect.json"),
      JSON.stringify({
        credentials: {
          openai: { authMode: "apiKey", secret, source: "manual" },
        },
      }),
      { mode: 0o600 }
    );
    const mig = await ensureOmegaUserDataMigrated({ env });
    expect(mig.migrated).toBe(true);
    const connectBackup = mig.items.find((i) => i.kind === "connect-normalize")?.backupPath;
    expect(connectBackup).toBeDefined();
    expect(existsSync(connectBackup!)).toBe(true);

    let out = "";
    const code = await authCommand(["logout", "--openai"], {
      env,
      stdout: { write: (chunk: string) => { out += chunk; } },
      stderr: { write: () => undefined },
    });
    expect(code).toBe(0);
    expect(out).toContain("Removed");
    expect(existsSync(connectBackup!)).toBe(false);
    expect(scrubConnectBackups(omegaHome, "openai")).toBe(0);
    const after = await new OmegaConnectStore({ env }).load();
    expect(after.credentials.openai).toBeUndefined();
  });

  it("cleans replaced keys, strips Bearer prefix, validates id before storing, isolates --project defaults, and preserves copied-project keys", async () => {
    const projectA = path.join(root, "proj-a");
    const projectB = path.join(root, "proj-b");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const store = new OmegaProviderStore({ env });

    const runReg = async (args: string[], opts: { cwd?: string; stdin?: string } = {}) => {
      let stdout = "";
      let stderr = "";
      const code = await providersRegistryCommand(args, {
        env,
        cwd: opts.cwd ?? projectA,
        store,
        stdout: { write: (s: string) => { stdout += s; } },
        stderr: { write: (s: string) => { stderr += s; } },
        readStdin: async () => opts.stdin ?? "",
      });
      return { code, stdout, stderr };
    };

    // 1. Invalid provider id refused BEFORE reading/storing a key (RC-344).
    const badId = await runReg(
      ["add", "--openai-compatible", "https://api.example.test/v1", "--id", "bad/id!", "--key-stdin"],
      { stdin: "sk-must-not-be-stored" }
    );
    expect(badId.code).toBe(2);
    expect((await store.list()).accounts).toHaveLength(0);

    // 2. Bearer prefix stripped + plaintext storage notice printed (RC-596, RC-593).
    const first = await runReg(
      ["add", "--openai-compatible", "https://api.example.test/v1", "--id", "acme", "--key-stdin"],
      { stdin: "Bearer sk-acme-key-one-111122223333" }
    );
    expect(first.code).toBe(0);
    expect(first.stderr).toContain("Bearer");
    expect(first.stdout).toContain("plain text");
    expect(first.stdout).toContain("--auth-env");

    const accountsAfterFirst = await store.accountsFor("acme");
    expect(accountsAfterFirst).toHaveLength(1);
    const firstAcctId = accountsAfterFirst[0]!.id;
    const firstSecret = await store.resolveSecret(firstAcctId);
    expect(firstSecret?.kind === "api-key" ? firstSecret.secret.reveal() : "").toBe(
      "sk-acme-key-one-111122223333"
    );

    // 3. --replace deletes the old account instead of orphaning it (RC-017).
    const replaced = await runReg(
      ["add", "--openai-compatible", "https://api.example.test/v1", "--id", "acme", "--key-stdin", "--replace"],
      { stdin: "sk-acme-key-two-444455556666" }
    );
    expect(replaced.code).toBe(0);
    const accountsAfterReplace = await store.accountsFor("acme");
    expect(accountsAfterReplace).toHaveLength(1);
    expect(accountsAfterReplace[0]!.id).not.toBe(firstAcctId);
    const globalDefaultId = (await store.list()).defaults["acme"];

    // 4. --project does not steal global default (RC-320).
    const projAdd = await runReg(
      ["add", "--openai-compatible", "https://api.example.test/v1", "--id", "acme", "--key-stdin", "--project"],
      { cwd: projectA, stdin: "sk-acme-proj-a-777788889999" }
    );
    expect(projAdd.code).toBe(0);
    expect((await store.list()).defaults["acme"]).toBe(globalDefaultId);

    // 5. Removing provider in a copied project does NOT delete the original project's stored key (RC-122).
    const projAConfig = path.join(projectA, ".omega", "models.json");
    mkdirSync(path.join(projectB, ".omega"), { recursive: true });
    writeFileSync(path.join(projectB, ".omega", "models.json"), readFileSync(projAConfig, "utf8"));
    const projBRemove = await runReg(["remove", "acme", "--project"], { cwd: projectB });
    expect(projBRemove.code).toBe(0);
    expect(projBRemove.stdout).toContain("kept shared stored key");

    const projAccountsStillPresent = await store.accountsFor("acme");
    expect(projAccountsStillPresent).toHaveLength(2);

    // Removing in the original project DOES delete its own stored key.
    const projARemove = await runReg(["remove", "acme", "--project"], { cwd: projectA });
    expect(projARemove.code).toBe(0);
    expect(projARemove.stdout).toContain("its stored key was deleted");
    expect(await store.accountsFor("acme")).toHaveLength(1);
  });
});
