import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { authCommand } from "../auth-command.js";
import type { ManagedSettings } from "../chat/managed-settings.js";
import { browserOpenCommand, openBrowserWithResult } from "../open-browser.js";
import { OAuthError, runOAuthLogin } from "./oauth-flow.js";
import type { ConnectOAuthProviderConfig } from "./providers.js";
import { OmegaConnectStore } from "./store.js";

// A policy file counts only when root owns it, so a test that runs as a normal user cannot write one.
const managedPolicy = vi.hoisted(() => ({ settings: undefined as ManagedSettings | undefined }));
vi.mock("../chat/managed-settings.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../chat/managed-settings.js")>();
  return {
    ...original,
    loadManagedSettings: (...args: Parameters<typeof original.loadManagedSettings>) =>
      managedPolicy.settings === undefined
        ? original.loadManagedSettings(...args)
        : { active: true, settings: managedPolicy.settings, errors: [] },
  };
});

function testLocalhostProvider(
  overrides: Partial<ConnectOAuthProviderConfig> = {},
): ConnectOAuthProviderConfig {
  return {
    vendor: "openai",
    label: "Test OAuth Provider",
    clientId: "test-client-id",
    authorizeUrl: "https://auth.example.test/oauth/authorize",
    tokenUrl: "https://auth.example.test/oauth/token",
    deviceAuthorizationUrl: "https://auth.example.test/oauth/device",
    redirectHost: "localhost",
    scopes: ["openid"],
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    confidence: "high",
    ...overrides,
  };
}

describe("OAuth browser sign-in resilience and login failure reason telemetry", () => {
  it("reports port_in_use with a --device hint when IPv4 loopback port is occupied", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupiedPort = (blocker.address() as AddressInfo).port;
    try {
      const provider = testLocalhostProvider({
        redirectUri: `http://localhost:${occupiedPort}/auth/callback`,
      });
      await expect(
        runOAuthLogin({
          provider,
          timeoutMs: 2_000,
          openBrowser: () => undefined,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(OAuthError);
        expect((err as OAuthError).code).toBe("port_in_use");
        expect((err as OAuthError).message).toContain("--device");
        return true;
      });
    } finally {
      blocker.close();
    }
  });

  it("fails closed with port_in_use when another process occupies [::1]:port on localhost redirect", async () => {
    const ipv6Blocker = createServer();
    const ipv6Available = await new Promise<boolean>((resolve) => {
      ipv6Blocker.once("error", () => resolve(false));
      ipv6Blocker.listen({ port: 0, host: "::1", ipv6Only: true }, () => resolve(true));
    });
    if (!ipv6Available) return;
    const occupiedPort = (ipv6Blocker.address() as AddressInfo).port;
    let openedBrowser = false;
    try {
      const provider = testLocalhostProvider({
        redirectUri: `http://localhost:${occupiedPort}/auth/callback`,
      });
      await expect(
        runOAuthLogin({
          provider,
          timeoutMs: 2_000,
          openBrowser: () => {
            openedBrowser = true;
          },
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(OAuthError);
        expect((err as OAuthError).code).toBe("port_in_use");
        expect((err as OAuthError).message).toContain("--device");
        return true;
      });
      expect(openedBrowser).toBe(false);
    } finally {
      ipv6Blocker.close();
    }
  });

  it("accepts localhost browser callbacks over both IPv4 (127.0.0.1) and IPv6 ([::1])", async () => {
    for (const targetHost of ["127.0.0.1", "[::1]"] as const) {
      if (targetHost === "[::1]") {
        const probe = createServer();
        const ok = await new Promise<boolean>((resolve) => {
          probe.once("error", () => resolve(false));
          probe.listen({ port: 0, host: "::1", ipv6Only: true }, () => {
            probe.close();
            resolve(true);
          });
        });
        if (!ok) continue;
      }
      const provider = testLocalhostProvider();
      const result = await runOAuthLogin({
        provider,
        timeoutMs: 5_000,
        openBrowser: async (authorizeUrl) => {
          const parsed = new URL(authorizeUrl);
          const redirectUri = parsed.searchParams.get("redirect_uri")!;
          const state = parsed.searchParams.get("state")!;
          const cb = new URL(redirectUri);
          cb.searchParams.set("code", `code-${targetHost}`);
          cb.searchParams.set("state", state);
          await fetch(cb.toString().replace("localhost", targetHost));
          return { opened: true };
        },
        fetch: (async () =>
          new Response(
            JSON.stringify({ access_token: `tok-${targetHost}-12345678`, expires_in: 3600 }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as typeof fetch,
      });
      expect(result.accessToken.reveal()).toBe(`tok-${targetHost}-12345678`);
    }
  });

  it("classifies timeout after failed browser launch as browser_not_opened while printing the authorize URL", async () => {
    const logs: string[] = [];
    const provider = testLocalhostProvider();
    await expect(
      runOAuthLogin({
        provider,
        timeoutMs: 60,
        log: (line) => logs.push(line),
        openBrowser: async () => ({ opened: false, errorCode: "ENOENT" }),
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(OAuthError);
      expect((err as OAuthError).code).toBe("browser_not_opened");
      return true;
    });
    const combined = logs.join("\n");
    expect(combined).toContain("https://auth.example.test/oauth/authorize");
    expect(combined).toContain("--device");
  });

  it("routes omega auth login google --oauth into API-key setup when OMEGA_OAUTH_GOOGLE_CLIENT_ID is unset", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-google-fallback-"));
    try {
      const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
      const store = new OmegaConnectStore({ dir: home });
      const out: string[] = [];
      const err: string[] = [];
      const googleKey = ["AIza", "FakeGoogleKey", "1234567890"].join("");
      const code = await authCommand(["login", "--google", "--oauth"], {
        stdout: { write: (s: string) => (out.push(s), true) },
        stderr: { write: (s: string) => (err.push(s), true) },
        env,
        store,
        isTty: true,
        prompt: async () => googleKey,
        fetch: (async () =>
          new Response(JSON.stringify({ models: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      });
      expect(code).toBe(0);
      expect(out.join("")).toContain("Google API key setup");
      expect((await store.load()).credentials.google?.authMode).toBe("apiKey");

      // Non-TTY without --accept-subscription-terms preserves the existing terms-gate exit 1.
      const nonTtyOut1: string[] = [];
      const nonTtyErr1: string[] = [];
      const nonTtyCode1 = await authCommand(["login", "--google", "--oauth", "--yes"], {
        stdout: { write: (s: string) => (nonTtyOut1.push(s), true) },
        stderr: { write: (s: string) => (nonTtyErr1.push(s), true) },
        env,
        store: new OmegaConnectStore({ dir: path.join(home, "non-tty-1") }),
        isTty: false,
      });
      expect(nonTtyCode1).toBe(1);

      // Non-TTY with --accept-subscription-terms preserves the existing refusal exit 2 naming --api-key.
      const nonTtyOut2: string[] = [];
      const nonTtyErr2: string[] = [];
      const nonTtyCode2 = await authCommand(
        ["login", "--google", "--oauth", "--accept-subscription-terms"],
        {
          stdout: { write: (s: string) => (nonTtyOut2.push(s), true) },
          stderr: { write: (s: string) => (nonTtyErr2.push(s), true) },
          env,
          store: new OmegaConnectStore({ dir: path.join(home, "non-tty-2") }),
          isTty: false,
        },
      );
      expect(nonTtyCode2).toBe(2);
      expect(nonTtyErr2.join("")).toContain("--api-key");

      // Managed settings allowing only oauth-browser/oauth-device must NOT fall back to api-key on TTY.
      managedPolicy.settings = { auth: { allowedLoginMethods: ["oauth-browser", "oauth-device"] } };
      const managedStore = new OmegaConnectStore({ dir: path.join(home, "managed-store") });
      let managedPromptCalls = 0;
      const managedOut: string[] = [];
      const managedErr: string[] = [];
      const managedCode = await authCommand(
        ["login", "--google", "--oauth", "--accept-subscription-terms"],
        {
          stdout: { write: (s: string) => (managedOut.push(s), true) },
          stderr: { write: (s: string) => (managedErr.push(s), true) },
          env,
          store: managedStore,
          isTty: true,
          prompt: async () => {
            managedPromptCalls += 1;
            return googleKey;
          },
        },
      );
      expect(managedCode).toBe(2);
      expect(managedPromptCalls).toBe(0);
      expect(managedOut.join("")).not.toContain("Google API key setup");
      expect((await managedStore.load()).credentials.google).toBeUndefined();
      managedPolicy.settings = undefined;

      // TUI terms-only prompt (supportsCodePastePrompt: false) must also skip the API-key fallback.
      const tuiStore = new OmegaConnectStore({ dir: path.join(home, "tui-store") });
      let tuiPromptCalls = 0;
      const tuiErr: string[] = [];
      const tuiCode = await authCommand(
        ["login", "--google", "--oauth", "--accept-subscription-terms"],
        {
          stdout: { write: () => true },
          stderr: { write: (s: string) => (tuiErr.push(s), true) },
          env,
          store: tuiStore,
          isTty: true,
          supportsCodePastePrompt: false,
          prompt: async () => {
            tuiPromptCalls += 1;
            return googleKey;
          },
        },
      );
      expect(tuiCode).toBe(2);
      expect(tuiPromptCalls).toBe(0);
      expect((await tuiStore.load()).credentials.google).toBeUndefined();
    } finally {
      managedPolicy.settings = undefined;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("builds direct rundll32.exe launch args on Windows without cmd.exe and preserves & and encoded quote + &", () => {
    const ampersandUrl =
      "https://auth.example.test/oauth/authorize?client_id=abc&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=s%251";
    const encodedQuoteAmpUrl =
      "https://mcp.example.test/authorize?client_id=mcp&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcb&note=a%22%26calc.exe";

    const first = browserOpenCommand(ampersandUrl, "win32", { SystemRoot: "C:\\Windows" });
    expect(first).toEqual({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", ampersandUrl],
    });
    expect(first?.command.toLowerCase()).not.toContain("cmd");

    const second = browserOpenCommand(encodedQuoteAmpUrl, "win32", { SYSTEMROOT: "D:\\Win\\" });
    expect(second).toEqual({
      command: "D:\\Win\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", encodedQuoteAmpUrl],
    });
  });

  it("rejects non-http(s) and control-character URLs in openBrowserWithResult without spawning", async () => {
    expect(browserOpenCommand("file:///C:/Windows/System32/calc.exe", "win32")).toBeUndefined();
    expect(browserOpenCommand("smb://evil.example/share", "win32")).toBeUndefined();
    expect(await openBrowserWithResult("javascript:alert(1)")).toEqual({
      opened: false,
      errorCode: "INVALID_URL",
    });
    expect(await openBrowserWithResult("https://example.test/\r\ninjected")).toEqual({
      opened: false,
      errorCode: "INVALID_URL",
    });
  });
});
