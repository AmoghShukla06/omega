import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveConnectBackend } from "./backend.js";
import { CONNECT_OAUTH_PROVIDERS } from "./providers.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";

describe("Connect supports native Claude subscription OAuth", () => {
  let home: string;
  let store: OmegaConnectStore;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-connect-claude-oauth-"));
    store = new OmegaConnectStore({ dir: home });
    await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "anthropic");
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-TESTTOKEN", "anthropic-oauth"),
      refreshToken: new RedactedSecret("sk-ant-ort01-TESTREFRESH", "anthropic-refresh"),
      source: "login",
      meta: { oauthFlow: "anthropic-pkce" }
    });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("resolves a stored Claude OAuth token as a bearer credential", async () => {
    const resolved = await resolveConnectBackend({
      vendor: "anthropic",
      store,
      env: {} as NodeJS.ProcessEnv
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.authMode).toBe("oauth");
    expect(resolved.source).toBe("store");
  });

  it("registers the native Anthropic PKCE OAuth provider", () => {
    expect(CONNECT_OAUTH_PROVIDERS.anthropic).toMatchObject({
      authorizeUrl: "https://claude.ai/oauth/authorize",
      tokenUrl: "https://platform.claude.com/v1/oauth/token",
      tokenUrlFallback: "https://console.anthropic.com/v1/oauth/token",
      headlessRedirectUri: "https://console.anthropic.com/oauth/code/callback",
      headlessMode: "code-paste",
      tokenContentType: "json"
    });
  });
});
