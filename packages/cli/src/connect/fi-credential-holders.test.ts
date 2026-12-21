import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REDACTED_PLACEHOLDER, redactSecretsInText, resolveFutureAgiTracingConfig } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { environmentSecretValues, knownSecretValues, stringifyRedacted } from "./known-secret-values.js";

// The FI credentials an Omega
// process holds are FI_API_KEY and FI_SECRET_KEY, the only FI credential names the runtime reads (core
// futureagi-tracing.ts and futureagi-exporter.ts). The collector the persistence callers use (knownSecretValues, at
// chat/session-store-v2.ts, chat/turn-checkpoint.ts and society/brain-store.ts) must supply both, so each caller's
// exact-value pass masks them before anything is written. Stated limits are pinned as limits. Values are synthetic.
// The FI reader TRIMS both values, so the collector also supplies the trimmed form; and a
// credential the chat holds through an MCP server config reaches the collector through registerHeldSecretValues, which
// the MCP credential-resolution boundary calls.

const FI_API = String.fromCharCode(48,97,49,98,50,99,51,100,52,101,53,102,52,48,55,49,56,50,57,51,97,52,98,53,99,54,100,55,101,56,102,57); // synthetic, built at runtime (pre-upload gate)
const FI_SECRET = String.fromCharCode(102,57,101,56,100,55,99,54,98,53,97,52,52,57,51,56,50,55,49,54,48,53,102,52,101,51,100,50,99,49,98,48); // synthetic, built at runtime (pre-upload gate)
let home = "";
const env = (extra: Record<string, string>): NodeJS.ProcessEnv => ({ OMEGA_HOME: home, HOME: home, PATH: process.env.PATH ?? "", ...extra });
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "omega-fi-holders-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

type Hook = { readonly registerHeldSecretValues?: (values: Iterable<string>) => void };
/** Read through a dynamic import, so this file compiles where the hook does not exist yet (the red commit). */
async function registerHeld(values: readonly string[]): Promise<void> {
  const module = (await import("./known-secret-values.js")) as Hook;
  expect(typeof module.registerHeldSecretValues).toBe("function");
  module.registerHeldSecretValues!(values);
}

describe("R-VAL: the FI credentials the process holds reach the persistence callers' exact-value pass", () => {
  it("knownSecretValues supplies FI_API_KEY and FI_SECRET_KEY", async () => {
    const values = await knownSecretValues(env({ FI_API_KEY: FI_API, FI_SECRET_KEY: FI_SECRET }));
    expect(values).toContain(FI_API);
    expect(values).toContain(FI_SECRET);
  });

  it("a record written the way the session store and the society brain write it carries neither value", async () => {
    const values = await knownSecretValues(env({ FI_API_KEY: FI_API, FI_SECRET_KEY: FI_SECRET }));
    const record = { metadata: { transcript: [{ role: "user", content: `use ${FI_API} with ${FI_SECRET}` }] }, notes: [FI_SECRET] };
    const bytes = stringifyRedacted(record, values, 2);
    expect(bytes).not.toContain(FI_API);
    expect(bytes).not.toContain(FI_SECRET);
    expect(bytes).toContain(REDACTED_PLACEHOLDER);
    expect(JSON.parse(bytes)).toMatchObject({ metadata: { transcript: [{ role: "user" }] } });
  });

  it("chat memory's text, redacted with the same collected values, carries neither value", async () => {
    const values = await knownSecretValues(env({ FI_API_KEY: FI_API, FI_SECRET_KEY: FI_SECRET }));
    const text = redactSecretsInText(`remember ${FI_API} and ${FI_SECRET} for tracing`, { values });
    expect(text).not.toContain(FI_API);
    expect(text).not.toContain(FI_SECRET);
    expect(text).toContain("remember ");
  });

  it("a padded FI_API_KEY/FI_SECRET_KEY: the trimmed credential the FI reader holds is collected and masked", async () => {
    const padded = env({ FI_API_KEY: `  ${FI_API}\t\n`, FI_SECRET_KEY: `\t${FI_SECRET}  ` });
    const held = resolveFutureAgiTracingConfig(padded);
    expect(held?.apiKey).toBe(FI_API);
    expect(held?.secretKey).toBe(FI_SECRET);
    const values = await knownSecretValues(padded);
    expect(values).toContain(FI_API);
    expect(values).toContain(FI_SECRET);
    const bytes = stringifyRedacted({ content: `bare ${FI_API} and ${FI_SECRET}` }, values);
    expect(bytes).not.toContain(FI_API);
    expect(bytes).not.toContain(FI_SECRET);
    const text = redactSecretsInText(`bare ${FI_API} and ${FI_SECRET}`, { values });
    expect(text).not.toContain(FI_API);
    expect(text).not.toContain(FI_SECRET);
  });

  it("a credential held through an MCP server config, registered at its resolution, is collected and masked", async () => {
    const mcpHeld = "1c2d3e4f5a6b47c8d9e0f1a2b3c4d5e6";
    await registerHeld([` ${mcpHeld} `]);
    const values = await knownSecretValues(env({}));
    expect(values).toContain(mcpHeld);
    expect(stringifyRedacted({ content: `mcp ${mcpHeld}` }, values)).not.toContain(mcpHeld);
    expect(redactSecretsInText(`mcp ${mcpHeld}`, { values })).not.toContain(mcpHeld);
  });

  it("stated limit: a held value under 8 characters is not registered (the 8-character floor)", async () => {
    await registerHeld(["sh0rt7"]);
    expect(await knownSecretValues(env({}))).not.toContain("sh0rt7");
  });

  it("a later String.prototype.trim does not answer for the registry (captured at load)", async () => {
    const value = "4d5e6f7a8b9c40d1e2f3a4b5c6d7e8f9";
    const module = (await import("./known-secret-values.js")) as Hook;
    expect(typeof module.registerHeldSecretValues).toBe("function");
    const original = String.prototype.trim;
    String.prototype.trim = function polluted(this: string) { return "polluted-trim-result"; };
    try {
      module.registerHeldSecretValues!([`  ${value}  `]);
    } finally {
      String.prototype.trim = original;
    }
    const values = await knownSecretValues(env({}));
    expect(values).toContain(value);
    expect(values).not.toContain("polluted-trim-result");
  });

  it("control: FI settings that are not credentials are not collected", () => {
    const values = environmentSecretValues(env({ FI_BASE_URL: "https://api.futureagi.example", FI_PROJECT_NAME: "omega-demo-project", OMEGA_FI_TRACING: "enabled-on", OMEGA_FI_CAPTURE_CONTENT: "metadata-only" }));
    expect(values).toEqual([]);
  });

  it("stated limit: a value under a name the field-name rule does not match is not collected (no blanket *_FI_* rule)", () => {
    expect(environmentSecretValues(env({ ACME_FI_ACCOUNT: FI_API }))).toEqual([]);
  });

  it("stated limit: a credential value under 8 characters is not collected (the 8-character floor)", () => {
    expect(environmentSecretValues(env({ FI_API_KEY: "abc1234" }))).toEqual([]);
  });

  // Last in this block: it resets the module registry, so no later test may register through a dynamic import.
  it("the registry refuses a value that is not a string, and fails closed past its bound (fresh module)", async () => {
    vi.resetModules();
    const fresh = (await import("./known-secret-values.js")) as Hook & { readonly knownSecretValues: typeof knownSecretValues };
    expect(typeof fresh.registerHeldSecretValues).toBe("function");
    expect(() => fresh.registerHeldSecretValues!([42 as unknown as string])).toThrow(/must be a string/u);
    const many = Array.from({ length: 4096 }, (_, index) => `held-value-${String(index).padStart(6, "0")}`);
    fresh.registerHeldSecretValues!(many);
    expect(() => fresh.registerHeldSecretValues!(["held-value-overflow"])).toThrow(/refused rather than persist/u);
    expect(() => fresh.registerHeldSecretValues!([many[0]!])).not.toThrow();
    let rejected = false;
    try { await fresh.knownSecretValues(env({})); } catch { rejected = true; }
    expect(rejected, "case registry refuses incomplete collection after admission refusal").toBe(true);
  });
});
