import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { inspect } from "node:util";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "@omega/core"; // the store loads it on its first write: loaded here, that wait is not counted against a test
import { RedactedSecret, redactPreview, scrubSecretFromText } from "./redacted-secret.js";
import { OmegaConnectStore, connectHomeDir, connectStorePath } from "./store.js";

const RAW = "sk-ant-api03-VERYSECRETTOKENvalue1234";

describe("RedactedSecret (never-print guardrail)", () => {
  it("redacts the value in EVERY implicit stringification path; only reveal() returns it", () => {
    const secret = new RedactedSecret(RAW, "anthropic-api-key");

    // reveal() is the only path to the raw value.
    expect(secret.reveal()).toBe(RAW);

    // Every coercion path returns the redacted preview (…last4), never the raw value.
    expect(`${secret}`).toBe("secret(anthropic-api-key:…1234)");
    expect(String(secret)).not.toContain("VERYSECRET");
    expect(JSON.stringify({ token: secret })).not.toContain("VERYSECRET");
    expect(JSON.stringify({ token: secret })).toContain("…1234");
    expect(inspect(secret)).not.toContain("VERYSECRET");
    expect(inspect({ nested: secret })).not.toContain("VERYSECRET");
    // The raw value is not an enumerable field (no leak via spread/keys).
    expect(JSON.stringify({ ...secret })).not.toContain("VERYSECRET");
    expect(Object.keys(secret)).not.toContain("reveal");
  });

  it("never reveals more than the last 4 chars, and nothing for short values", () => {
    expect(redactPreview("longenoughsecret", "k")).toBe("secret(k:…)"); // 16 < 20
    expect(redactPreview("short", "k")).toBe("secret(k:…)");
  });

  it("scrubSecretFromText replaces raw occurrences with the preview", () => {
    const secret = new RedactedSecret(RAW, "k");
    const leaked = `Authorization: Bearer ${RAW}\nx-other: fine`;
    const scrubbed = scrubSecretFromText(leaked, secret);
    expect(scrubbed).not.toContain(RAW);
    expect(scrubbed).toContain("secret(k:…1234)");
  });
});

describe("OmegaConnectStore (machine-global, fail-closed perms)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-connect-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function store(): OmegaConnectStore {
    return new OmegaConnectStore({ dir: home });
  }

  it("resolves the home from OMEGA_HOME override, else ~/.omega", () => {
    expect(connectHomeDir({ OMEGA_HOME: "/tmp/custom-omega" } as NodeJS.ProcessEnv)).toBe("/tmp/custom-omega");
    expect(connectStorePath({ OMEGA_HOME: "/tmp/custom-omega" } as NodeJS.ProcessEnv)).toBe(
      "/tmp/custom-omega/connect.json"
    );
    expect(connectHomeDir({} as NodeJS.ProcessEnv)).toMatch(/\.omega$/);
  });

  it("an absent store loads as an empty, un-acknowledged config", async () => {
    const config = await store().load();
    expect(config).toMatchObject({ version: 1, tosAcknowledged: false, credentials: {} });
  });

  it("persists a credential atomically with 0600 file in a 0700 dir; round-trips as a RedactedSecret", async () => {
    await store().setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(RAW, "anthropic-apiKey"),
      source: "manual"
    });

    const file = path.join(home, "connect.json");
    // File mode is 0600, dir mode is 0700 (fail-closed perms).
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);

    // The raw secret IS on disk (the file is the protection boundary)…
    expect(await readFile(file, "utf8")).toContain(RAW);

    // …but it loads back wrapped so it cannot leak in memory.
    const loaded = await store().load();
    const cred = loaded.credentials.anthropic;
    expect(cred?.authMode).toBe("apiKey");
    expect(cred?.secret.reveal()).toBe(RAW);
    expect(JSON.stringify(loaded)).not.toContain(RAW);
  });

  it("FAIL-CLOSED: refuses to load a group/other-readable secret file with a chmod remediation", async () => {
    await store().setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(RAW, "k")
    });
    const file = path.join(home, "connect.json");
    // Make it world-readable — the store must refuse it.
    chmodSync(file, 0o644);
    await expect(store().load()).rejects.toThrow(/group\/other-accessible|chmod 600/);
  });

  it("FAIL-CLOSED: refuses to load a symlinked connect.json", async () => {
    if (process.platform === "win32") return;
    const targetDir = mkdtempSync(path.join(tmpdir(), "omega-connect-target-"));
    try {
      const target = path.join(targetDir, "target-connect.json");
      writeFileSync(
        target,
        JSON.stringify({
          version: 1,
          tosAcknowledged: false,
          credentials: { anthropic: { vendor: "anthropic", authMode: "apiKey", secret: RAW } }
        }),
        { encoding: "utf8", mode: 0o600 }
      );
      symlinkSync(target, path.join(home, "connect.json"));
      await expect(store().load()).rejects.toThrow(/symbolic link/i);
    } finally {
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("FAIL-CLOSED: refuses a FIFO connect.json immediately without hanging", async () => {
    if (process.platform === "win32") return;
    const fifo = path.join(home, "connect.json");
    execFileSync("mkfifo", ["-m", "644", fifo]);
    const started = Date.now();
    await expect(store().load()).rejects.toThrow(/not a regular file/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("round-trips an OAuth credential with refresh token + expiry, all redacted", async () => {
    const expiresAt = 1_900_000_000_000;
    await store().setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-ACCESStoken9999", "anthropic-oauth"),
      refreshToken: new RedactedSecret("sk-ant-ort01-REFRESHtoken8888", "anthropic-refresh"),
      expiresAt,
      source: "login",
      meta: { subscriptionType: "pro" }
    });

    const loaded = await store().load();
    const cred = loaded.credentials.anthropic;
    expect(cred?.authMode).toBe("oauth");
    expect(cred?.secret.reveal()).toBe("sk-ant-oat01-ACCESStoken9999");
    expect(cred?.refreshToken?.reveal()).toBe("sk-ant-ort01-REFRESHtoken8888");
    expect(cred?.expiresAt).toBe(expiresAt);
    expect(cred?.source).toBe("login");
    expect(cred?.meta?.subscriptionType).toBe("pro");
    // No raw token in any serialization of the loaded config.
    expect(JSON.stringify(loaded)).not.toContain("ACCESStoken");
    expect(JSON.stringify(loaded)).not.toContain("REFRESHtoken");
  });

  it("atomically refuses a stale OAuth refresh write after a newer login", async () => {
    const credentials = store();
    const oldAccess = new RedactedSecret("old-access-secret", "openai-oauth");
    const oldRefresh = new RedactedSecret("old-refresh-secret", "openai-refresh");
    await credentials.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: oldAccess,
      refreshToken: oldRefresh,
      meta: { chatgptAccountId: "acct_original" }
    });
    await credentials.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("new-login-access", "openai-oauth"),
      refreshToken: new RedactedSecret("new-login-refresh", "openai-refresh"),
      meta: { chatgptAccountId: "acct_new_login" }
    });

    const persisted = await credentials.compareAndSetOAuthCredential("openai", {
      accessToken: oldAccess,
      refreshToken: oldRefresh,
      accountId: "acct_original"
    }, {
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("stale-refresh-access", "openai-oauth"),
      refreshToken: new RedactedSecret("stale-refresh-token", "openai-refresh"),
      meta: { chatgptAccountId: "acct_original" }
    });

    expect(persisted).toBe(false);
    const current = (await credentials.load()).credentials.openai;
    expect(current?.secret.reveal()).toBe("new-login-access");
    expect(JSON.stringify(current)).not.toContain("new-login-access");
    expect(JSON.stringify(current)).not.toContain("new-login-refresh");
  });

  it("acknowledgeTos flips the gate; clearCredential removes one vendor", async () => {
    let config = await store().acknowledgeTos("2026-06-10T00:00:00.000Z");
    expect(config.tosAcknowledged).toBe(true);
    expect(config.tosAcknowledgedAt).toBe("2026-06-10T00:00:00.000Z");

    await store().setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("sk-openai-KEY12345", "openai-apiKey")
    });
    config = await store().clearCredential("openai");
    expect(config.credentials.openai).toBeUndefined();
    // The ToS acknowledgment survives credential changes.
    expect(config.tosAcknowledged).toBe(true);
  });
});

// The CLI's last-4 display convention. The final 4 characters only, never any part
// of the start, and only for a secret of 20 or more characters.
describe("redactPreview follows the last-4 display convention", () => {
  it("19 characters show no suffix; 20 show the final 4 and none of the first", () => {
    const short = "ABCDEFGHIJKLMNOP9xyz".slice(1); // 19
    const long = "ABCDEFGHIJKLMNOP9xyz"; // 20
    expect(redactPreview(short, "k")).toBe("secret(k:…)");
    expect(redactPreview(long, "k")).toBe("secret(k:…9xyz)");
    expect(redactPreview(long, "k")).not.toContain("ABCD");
    expect(`${new RedactedSecret(short, "k")}`).toBe("secret(k:…)");
    expect(JSON.stringify({ token: new RedactedSecret(long, "k") })).toBe('{"token":"secret(k:…9xyz)"}');
  });
});

describe("redactPreview: one partial disclosure of a secret, never another", () => {
  it("the output holds the final 4 and no other 4-character run of the secret, also when it is printed twice", () => {
    const value = "QZ7KXW2VJR8MPL4TNYB9xyz"; // 23
    const output = JSON.stringify({ a: new RedactedSecret(value, "k"), b: new RedactedSecret(value, "k"), text: `${new RedactedSecret(value, "k")}` });
    for (let index = 0; index + 4 < value.length; index += 1) expect(output, value.slice(index, index + 4)).not.toContain(value.slice(index, index + 4));
    expect(output.split("9xyz").length - 1).toBe(3);
  });
});

// Declared last so the lines above keep their numbers (docs cite them).
describe("OmegaConnectStore.removeUnusedClaudeToken: a compare-and-remove of the anthropic OAuth entry", () => {
  const TOKEN = ["sk", "ant", "oat01", "STOREtoken5151"].join("-");
  let dir: string;
  let store: OmegaConnectStore;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-connect-remove-token-"));
    store = new OmegaConnectStore({ dir });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function seed(authMode: "oauth" | "apiKey"): Promise<string> {
    await store.acknowledgeTos("2026-12-22T00:00:00Z");
    await store.setCredential({ vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("sk-openai-KEPTkey", "openai-apiKey"), source: "manual" });
    await store.setCredential({
      vendor: "anthropic",
      authMode,
      secret: new RedactedSecret(TOKEN, `anthropic-${authMode}`),
      ...(authMode === "oauth" ? { refreshToken: new RedactedSecret("sk-ant-ort01-STOREREFRESH", "anthropic-refresh") } : {}),
      source: authMode === "oauth" ? "login" : "manual"
    });
    return await readFile(store.file, "utf8");
  }

  it("removes the matching OAuth entry, with its refresh token, and keeps every other entry as written", async () => {
    const before = JSON.parse(await seed("oauth")) as { credentials: Record<string, unknown> };
    expect(await store.removeUnusedClaudeToken(new RedactedSecret(TOKEN, "anthropic-oauth"))).toBe(true);
    const after = await readFile(store.file, "utf8");
    delete before.credentials.anthropic;
    expect(JSON.parse(after)).toEqual(before);
    expect(after).not.toContain("STOREREFRESH");
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe("sk-openai-KEPTkey");
  });

  it("removes nothing when the stored token differs or the entry is an API key", async () => {
    const oauth = await seed("oauth");
    expect(await store.removeUnusedClaudeToken(new RedactedSecret(`${TOKEN}-other`, "anthropic-oauth"))).toBe(false);
    expect(await readFile(store.file, "utf8")).toBe(oauth);
    const key = await seed("apiKey");
    expect(await store.removeUnusedClaudeToken(new RedactedSecret(TOKEN, "anthropic-apiKey"))).toBe(false);
    expect(await readFile(store.file, "utf8")).toBe(key);
  });

  it("returns false without creating the file when connect.json is absent", async () => {
    expect(await store.removeUnusedClaudeToken(new RedactedSecret(TOKEN, "anthropic-oauth"))).toBe(false);
    await expect(readFile(store.file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
