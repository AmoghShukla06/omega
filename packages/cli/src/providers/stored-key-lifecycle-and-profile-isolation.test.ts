import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand } from "../auth-command.js";
import { resolveActiveProfileName } from "../chat/profiles.js";
import { main as cliMain } from "../cli-main.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  type ConnectVendor,
  InvalidOmegaProfileError,
  OmegaConnectStore,
  connectHomeDir,
  profileHomeDir,
  validateOmegaProfileEnv,
} from "../connect/store.js";
import { providersRegistryCommand } from "../models-registry-command.js";
import { ensureOmegaUserDataMigrated, scrubConnectBackups } from "../user-data-migration.js";
import { OmegaProviderStore } from "./provider-store.js";

const CLI_DIST_DIR = path.resolve(import.meta.dirname, "..", "..", "dist");

function runNodeScript(
  script: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stderr });
    });
  });
}

describe("stored key lifecycle, lock recovery, and profile validation", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-stored-keys-"));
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

  it("reclaims stale providers.json.lock and connect.lock from a dead PID or old lockfile", async () => {
    const providerStore = new OmegaProviderStore({ env });
    mkdirSync(providerStore.dir, { recursive: true, mode: 0o700 });
    const providerLock = `${providerStore.file}.lock`;
    writeFileSync(
      providerLock,
      JSON.stringify({ pid: 99999999, token: "dead-owner", at: "2020-01-01T00:00:00.000Z" }),
      { mode: 0o600 },
    );
    const created = await providerStore.addAccount({
      providerId: "openai",
      label: "After dead pid",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret("sk-after-dead-pid-1234567890", "test"),
      },
    });
    expect(created.id).toBeTruthy();
    expect(existsSync(providerLock)).toBe(false);

    // Legacy empty lockfile older than threshold is also reclaimed.
    writeFileSync(providerLock, "", { mode: 0o600 });
    const oldDate = new Date(Date.now() - 60_000);
    utimesSync(providerLock, oldDate, oldDate);
    expect(await providerStore.removeAccount(created.id)).toBe(true);
    expect(existsSync(providerLock)).toBe(false);

    // Same recovery for connect.lock (dead PID and legacy old empty lockfile).
    const connectStore = new OmegaConnectStore({ env });
    const connectLock = path.join(connectStore.dir, "connect.lock");
    writeFileSync(
      connectLock,
      JSON.stringify({ pid: 99999999, token: "dead-connect", at: "2020-01-01T00:00:00.000Z" }),
      { mode: 0o600 },
    );
    await connectStore.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("sk-connect-dead-pid-1234567890", "test"),
      source: "manual",
    });
    expect(existsSync(connectLock)).toBe(false);
    expect((await connectStore.load()).credentials.openai?.secret.reveal()).toBe(
      "sk-connect-dead-pid-1234567890",
    );

    writeFileSync(connectLock, "", { mode: 0o600 });
    utimesSync(connectLock, oldDate, oldDate);
    await connectStore.clearCredential("openai");
    expect((await connectStore.load()).credentials.openai).toBeUndefined();
    expect(existsSync(connectLock)).toBe(false);
  });

  it("loses zero writes when 8 processes contend over a stale providers.lock or connect.lock", async () => {
    const providerStoreUrl = pathToFileURL(
      path.join(CLI_DIST_DIR, "providers", "provider-store.js"),
    ).href;
    const connectStoreUrl = pathToFileURL(path.join(CLI_DIST_DIR, "connect", "store.js")).href;
    const secretUrl = pathToFileURL(path.join(CLI_DIST_DIR, "connect", "redacted-secret.js")).href;
    const omegaHome = env.OMEGA_HOME!;
    mkdirSync(omegaHome, { recursive: true, mode: 0o700 });
    const oldDate = new Date(Date.now() - 60_000);

    // 1. providers.json.lock with 8 concurrent child writers
    const providerLock = path.join(omegaHome, "providers.json.lock");
    writeFileSync(providerLock, "", { mode: 0o600 });
    utimesSync(providerLock, oldDate, oldDate);
    const providerWriters = Array.from({ length: 8 }, (_, idx) => {
      const script = `
        import { OmegaProviderStore } from ${JSON.stringify(providerStoreUrl)};
        import { RedactedSecret } from ${JSON.stringify(secretUrl)};
        const store = new OmegaProviderStore({ env: process.env });
        await store.addAccount({
          providerId: "openai",
          label: "writer-${idx}",
          authMethod: "api-key",
          material: { kind: "api-key", secret: new RedactedSecret("sk-multi-proc-provider-${idx}-1234567890", "test") },
        });
      `;
      return runNodeScript(script, env);
    });
    const providerResults = await Promise.all(providerWriters);
    expect(providerResults.every((r) => r.code === 0)).toBe(true);
    const providerView = await new OmegaProviderStore({ env }).list();
    expect(providerView.accounts).toHaveLength(8);
    expect(new Set(providerView.accounts.map((a) => a.label)).size).toBe(8);
    expect(existsSync(providerLock)).toBe(false);

    // 2. connect.lock with 8 concurrent child writers across 8 distinct vendors
    const vendors: readonly ConnectVendor[] = [
      "openai",
      "anthropic",
      "google",
      "groq",
      "openrouter",
      "xai",
      "deepseek",
      "mistral",
    ];
    const connectLock = path.join(omegaHome, "connect.lock");
    writeFileSync(connectLock, "", { mode: 0o600 });
    utimesSync(connectLock, oldDate, oldDate);
    const connectWriters = vendors.map((vendor, idx) => {
      const script = `
        import { OmegaConnectStore } from ${JSON.stringify(connectStoreUrl)};
        import { RedactedSecret } from ${JSON.stringify(secretUrl)};
        const store = new OmegaConnectStore({ env: process.env });
        await store.setCredential({
          vendor: ${JSON.stringify(vendor)},
          authMode: "apiKey",
          secret: new RedactedSecret("sk-multi-proc-connect-${idx}-1234567890", "test"),
          source: "manual",
        });
      `;
      return runNodeScript(script, env);
    });
    const connectResults = await Promise.all(connectWriters);
    expect(connectResults.every((r) => r.code === 0)).toBe(true);
    const connectConfig = await new OmegaConnectStore({ env }).load();
    for (const [idx, vendor] of vendors.entries()) {
      expect(connectConfig.credentials[vendor]?.secret.reveal()).toBe(
        `sk-multi-proc-connect-${idx}-1234567890`,
      );
    }
    expect(existsSync(connectLock)).toBe(false);
  }, 30_000);

  it("reports only the file path without quoting secret contents when providers.json is invalid JSON", async () => {
    const store = new OmegaProviderStore({ env });
    mkdirSync(store.dir, { recursive: true, mode: 0o700 });
    writeFileSync(store.file, "{sk-super-secret-value-must-not-appear", { mode: 0o600 });
    let errMsg = "";
    try {
      await store.list();
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error);
    }
    expect(errMsg).toContain(store.file);
    expect(errMsg).not.toContain("sk-super-secret-value-must-not-appear");
  });

  it("refuses invalid OMEGA_PROFILE in validators and exits with code 2 from cli-main", async () => {
    const badEnv = { ...env, OMEGA_PROFILE: "../../etc" };
    expect(() => validateOmegaProfileEnv(badEnv)).toThrow(InvalidOmegaProfileError);
    expect(() => resolveActiveProfileName(badEnv)).toThrow(/OMEGA_PROFILE/);
    expect(connectHomeDir(badEnv)).toBe(env.OMEGA_HOME);
    expect(profileHomeDir(env.OMEGA_HOME!, "../escape")).toBe(env.OMEGA_HOME);

    const prevProfile = process.env.OMEGA_PROFILE;
    const prevHome = process.env.OMEGA_HOME;
    const prevExitCode = process.exitCode;
    let capturedStderr = "";
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      capturedStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    try {
      process.env.OMEGA_HOME = env.OMEGA_HOME;
      process.env.OMEGA_PROFILE = "../escape";
      process.exitCode = undefined;
      await cliMain(["auth", "status"]);
      expect(process.exitCode).toBe(2);
      expect(capturedStderr).toContain("OMEGA_PROFILE");
    } finally {
      process.stderr.write = origWrite;
      if (prevProfile === undefined) delete process.env.OMEGA_PROFILE;
      else process.env.OMEGA_PROFILE = prevProfile;
      if (prevHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = prevHome;
      process.exitCode = prevExitCode;
    }
  });

  it("skips auto-migration when running logout or auth logout through cli-main", async () => {
    const omegaHome = env.OMEGA_HOME!;
    mkdirSync(omegaHome, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(omegaHome, "connect.json"),
      JSON.stringify({
        credentials: {
          openai: {
            authMode: "apiKey",
            secret: "sk-pre-logout-no-migrate-123456",
            source: "manual",
          },
        },
      }),
      { mode: 0o600 },
    );
    const prevProfile = process.env.OMEGA_PROFILE;
    const prevHome = process.env.OMEGA_HOME;
    const prevExitCode = process.exitCode;
    const origOutWrite = process.stdout.write.bind(process.stdout);
    const origErrWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      process.env.OMEGA_HOME = omegaHome;
      delete process.env.OMEGA_PROFILE;
      process.exitCode = undefined;
      await cliMain(["auth", "logout", "--openai"]);
      expect(process.exitCode).toBe(0);
      expect(existsSync(path.join(omegaHome, "backups"))).toBe(false);
    } finally {
      process.stdout.write = origOutWrite;
      process.stderr.write = origErrWrite;
      if (prevProfile === undefined) delete process.env.OMEGA_PROFILE;
      else process.env.OMEGA_PROFILE = prevProfile;
      if (prevHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = prevHome;
      process.exitCode = prevExitCode;
    }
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
      { mode: 0o600 },
    );
    const mig = await ensureOmegaUserDataMigrated({ env });
    expect(mig.migrated).toBe(true);
    const connectBackup = mig.items.find((i) => i.kind === "connect-normalize")?.backupPath;
    expect(connectBackup).toBeDefined();
    expect(existsSync(connectBackup!)).toBe(true);

    let out = "";
    const code = await authCommand(["logout", "--openai"], {
      env,
      stdout: {
        write: (chunk: string) => {
          out += chunk;
          return true;
        },
      },
      stderr: { write: () => true },
    });
    expect(code).toBe(0);
    expect(out).toContain("Removed");
    expect(existsSync(connectBackup!)).toBe(false);
    expect(scrubConnectBackups(omegaHome, "openai")).toBe(0);
    const after = await new OmegaConnectStore({ env }).load();
    expect(after.credentials.openai).toBeUndefined();
  });

  it("cleans replaced keys, strips Bearer prefix, validates id before storing, rolls back on overlay save failure, refuses --key-stdin with --project, and deletes no key when a project entry is removed", async () => {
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
        stdout: {
          write: (s: string) => {
            stdout += s;
          },
        },
        stderr: {
          write: (s: string) => {
            stderr += s;
          },
        },
        readStdin: async () => opts.stdin ?? "",
      });
      return { code, stdout, stderr };
    };

    // 1. Invalid provider id refused before reading/storing a key.
    const badId = await runReg(
      [
        "add",
        "--openai-compatible",
        "https://api.example.test/v1",
        "--id",
        "bad/id!",
        "--key-stdin",
      ],
      { stdin: "sk-must-not-be-stored" },
    );
    expect(badId.code).toBe(2);
    expect((await store.list()).accounts).toHaveLength(0);

    // 2. When saving the overlay fails, the newly stored account is rolled back.
    const ownFile = path.join(env.OMEGA_HOME!, "models.json");
    mkdirSync(ownFile, { recursive: true });
    const failedSave = await runReg(
      [
        "add",
        "--openai-compatible",
        "https://api.example.test/v1",
        "--id",
        "rollback-me",
        "--key-stdin",
      ],
      { stdin: "sk-must-be-rolled-back-1234567890" },
    );
    expect(failedSave.code).toBe(1);
    expect(await store.accountsFor("rollback-me")).toHaveLength(0);
    rmSync(ownFile, { recursive: true });

    // 3. Bearer prefix stripped and plaintext storage notice printed.
    const first = await runReg(
      ["add", "--openai-compatible", "https://api.example.test/v1", "--id", "acme", "--key-stdin"],
      { stdin: "Bearer sk-acme-key-one-111122223333" },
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
      "sk-acme-key-one-111122223333",
    );

    // 4. --replace deletes the old account instead of orphaning it.
    const replaced = await runReg(
      [
        "add",
        "--openai-compatible",
        "https://api.example.test/v1",
        "--id",
        "acme",
        "--key-stdin",
        "--replace",
      ],
      { stdin: "sk-acme-key-two-444455556666" },
    );
    expect(replaced.code).toBe(0);
    const accountsAfterReplace = await store.accountsFor("acme");
    expect(accountsAfterReplace).toHaveLength(1);
    expect(accountsAfterReplace[0]!.id).not.toBe(firstAcctId);
    const globalDefaultId = (await store.list()).defaults.acme;

    // 5. --project takes no stored key: refused before one is stored, and the default stays.
    const projAdd = await runReg(
      [
        "add",
        "--openai-compatible",
        "https://api.example.test/v1",
        "--id",
        "acme",
        "--key-stdin",
        "--project",
      ],
      { cwd: projectA, stdin: "sk-acme-proj-a-777788889999" },
    );
    expect(projAdd.code).toBe(2);
    expect(projAdd.stderr).toContain("drop --project");
    expect(await store.accountsFor("acme")).toHaveLength(1);
    expect((await store.list()).defaults.acme).toBe(globalDefaultId);

    // 6. A project's entry only names a key, so removing it deletes none: not the person's own, and not one an
    // earlier version stored for a project file, there or in a copy of the project.
    const projAConfig = path.join(projectA, ".omega", "models.json");
    const older = await store.addAccount({
      providerId: "acme",
      label: "acme key",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret("sk-acme-proj-a-777788889999", "acme-api-key"),
      },
      makeDefault: false,
      meta: { overlayPath: projAConfig, layer: "project" },
    });
    for (const credential of [globalDefaultId, older.id]) {
      for (const cwd of [projectA, projectB]) {
        mkdirSync(path.join(cwd, ".omega"), { recursive: true });
        const acme = { baseUrl: "https://api.example.test/v1", auth: { credential } };
        writeFileSync(
          path.join(cwd, ".omega", "models.json"),
          JSON.stringify({ providers: { acme } }),
        );
        const removed = await runReg(["remove", "acme", "--project"], { cwd });
        expect(removed.code).toBe(0);
        expect(removed.stdout).toContain(
          credential === older.id
            ? `kept (account ${older.id}): ${cwd === projectA ? "a project's entry only names a key" : `it was stored for ${projAConfig}, which no longer uses it`}; omega providers remove ${older.id} deletes it.`
            : `kept (account ${globalDefaultId}): your own provider acme uses it.`,
        );
        expect(await store.accountsFor("acme")).toHaveLength(2);
      }
    }

    // Removing it from the person's own file deletes the key stored for it, and only that one, though the folder's
    // project file names the key too.
    const acme = { baseUrl: "https://api.example.test/v1", auth: { credential: globalDefaultId } };
    writeFileSync(projAConfig, JSON.stringify({ providers: { acme } }));
    const ownRemove = await runReg(["remove", "acme", "--global"]);
    expect(ownRemove.code).toBe(0);
    expect(ownRemove.stdout).toContain("its stored key was deleted");
    expect((await store.accountsFor("acme")).map(({ id }) => id)).toEqual([older.id]);

    // A key stored for another models.json stays, and the line names that file, the account and how to delete it.
    writeFileSync(
      path.join(env.OMEGA_HOME!, "models.json"),
      JSON.stringify({ providers: { acme: { ...acme, auth: { credential: older.id } } } }),
    );
    const replacedOther = await runReg([
      "add",
      "--openai-compatible",
      "https://api.example.test/v1",
      "--id",
      "acme",
      "--keyless",
      "--replace",
    ]);
    expect(replacedOther.stdout).toContain(
      `kept (account ${older.id}): it was stored for ${projAConfig}, which no longer uses it; omega providers remove ${older.id} deletes it.`,
    );
    expect(await store.accountsFor("acme")).toHaveLength(1);
  });
});
