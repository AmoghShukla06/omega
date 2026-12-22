import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import "@omega/core"; // the store loads it on its first write: loaded here, that wait is not counted against a test
import { OmegaAccountStore } from "./account/session-store.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
const roots: string[] = [];
function root() { const value = mkdtempSync(path.join(tmpdir(), "c26-rest-stores-")); roots.push(value); return value; }
afterEach(() => { for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true }); });
describe("C26-CLI-REST", () => {
  it("NEW-cli-001 loads an origin-bound nonpersistent environment account session", async () => {
    const token = randomUUID(), store = new OmegaAccountStore({ dir: root(), env: {
      OMEGA_ACCOUNT_TOKEN: token, OMEGA_SERVER_URL: "HTTPS://ACCOUNT.EXAMPLE:443"
    } });
    const session = await store.load();
    expect(session?.token.reveal() === token && session.serverUrl === "https://account.example" && session.source === "environment", "environment credential is selected and origin-bound").toBe(true);
    expect(existsSync(store.file)).toBe(false);
    const unbound = new OmegaAccountStore({ dir: root(), env: { OMEGA_ACCOUNT_TOKEN: randomUUID() } });
    await expect(unbound.load()).rejects.toThrow("OMEGA_SERVER_URL");
  });
  it("NEW-cli-002 duplicate allocation preserves old credential and default", async () => {
    const store = new OmegaProviderStore({ dir: root(), env: {} });
    const firstSecret = randomUUID(), secondSecret = randomUUID();
    const input = (secret: string) => ({ providerId: "openai", label: "fixture", authMethod: "api-key" as const,
      material: { kind: "api-key" as const, secret: new RedactedSecret(secret, "fixture") }, idSeed: "collision" });
    const first = await store.addAccount(input(firstSecret)), second = await store.addAccount(input(secondSecret));
    expect(first.id !== second.id, "occupied IDs are retried, not overwritten").toBe(true);
    const kept = await store.resolveSecret(first.id);
    expect(kept?.kind === "api-key" && kept.secret.reveal() === firstSecret, "original credential remains usable").toBe(true);
    expect((await store.list()).defaults.openai).toBe(first.id);
  });
});
