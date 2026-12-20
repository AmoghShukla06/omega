// Any stored Anthropic OAuth credential (legacy OR v1.4.0 anthropic-pkce) is quarantined across
// every readiness surface: setup, model picker, first-run wizard, /setup checks, echo notice,
// and provider accounts. Claude subscriptions run through `--backend claude-code` instead.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { detectProviders } from "./chat/onboarding-wizard.js";
import { inspectSetupStoredCredentials } from "./chat/setup-credentials.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore, hasUsableStoredCredential } from "./connect/store.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { setupCommand } from "./setup-command.js";

const request = { messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as unknown as ModelRequest;

describe.skip("legacy Anthropic OAuth quarantine readiness behavior", () => {
  let home: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-oauth-quarantine-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-claude-oauth-quarantine-ws-"));
    env = { OMEGA_HOME: home, OMEGA_PROVIDERS_FILE: path.join(home, "providers.json") } as NodeJS.ProcessEnv;
    const store = new OmegaConnectStore({ dir: home });
    await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "anthropic");
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-QUARANTINED", "anthropic-oauth"),
      source: "login",
      meta: { oauthFlow: "anthropic-pkce" }
    });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  function setup(args: readonly string[], runEnv: NodeJS.ProcessEnv = env): Promise<{ code: number; text: string }> {
    const out: string[] = [];
    return setupCommand(args, {
      stdout: { write: (value: string) => (out.push(value), true) },
      env: runEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    }).then((code) => ({ code, text: out.join("") }));
  }

  it("omega setup does not count it as ready and prints the quarantine notice", async () => {
    const { text } = await setup([]);
    expect(text).toContain("Not used:");
    expect(text).toContain("omega chat --backend claude-code");
    expect(text).not.toMatch(/ready (?:for|to chat with): anthropic/iu);
  });

  it("omega setup --json excludes anthropic from readyBackends", async () => {
    const { text } = await setup(["--json"]);
    const receipt = (JSON.parse(text) as { setupOnboarding: { credentials: { status: string; readyBackends: { backend: string }[] } } }).setupOnboarding;
    expect(receipt.credentials.status).toBe("missing");
    expect(receipt.credentials.readyBackends.map((b) => b.backend)).not.toContain("anthropic");
  });

  it("omega setup --answers --check does not treat the quarantined token as a valid stored credential", async () => {
    const { text } = await setup(["--answers", JSON.stringify({ backend: "anthropic", model: "claude-sonnet-4-6" }), "--dry-run", "--check"]);
    expect(text).not.toContain("anthropic stored credential present");
  });

  it("detectProviders, hasUsableStoredCredential, /setup checks, echo notice, and provider accounts all skip it", async () => {
    expect(detectProviders(env).find((p) => p.vendor === "anthropic")).toMatchObject({ configured: false, via: "none" });
    expect(hasUsableStoredCredential(await new OmegaConnectStore({ dir: home }).load())).toBe(false);
    expect((await inspectSetupStoredCredentials(env)).vendors).not.toContain("anthropic");

    const resolved = await resolveChatBackend({ env }, []);
    if (!resolved.ok) throw new Error(resolved.message);
    const content = String((await resolved.provider.generate(request)).content);
    expect(content).not.toContain("Found a stored anthropic credential");

    const view = await new OmegaProviderStore({ dir: home, env }).list();
    expect(view.accounts.map((account) => account.id)).not.toContain("acct_anthropic_legacy");
  });

  it("falls back to ANTHROPIC_API_KEY env var cleanly when present alongside the quarantined token", async () => {
    const withKey = { ...env, ANTHROPIC_API_KEY: "sk-ant-api03-ENV" } as NodeJS.ProcessEnv;
    expect((await setup([], withKey)).text).toContain("anthropic (apiKey via ANTHROPIC_API_KEY)");
    expect(detectProviders(withKey).find((p) => p.vendor === "anthropic")).toMatchObject({ configured: true, via: "env", authMode: "apiKey" });
  });
});
