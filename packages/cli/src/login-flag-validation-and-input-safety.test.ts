import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand, loginCommand, type AuthCommandIo } from "./auth-command.js";
import { setupCommand } from "./setup-command.js";
import { providersRegistryCommand } from "./models-registry-command.js";
import { providersCommand } from "./providers/providers-command.js";
import {
  gatewayLogoutCommand,
  runCliLogoutCommand,
  shouldRouteLogoutToAuth,
} from "./gateway-cli-commands.js";
import { runFastAuthStatus } from "./startup-fast-path.js";
import { loadGatewayAuth, saveGatewayAuth } from "./gateway-auth-store.js";
import { logoutGatewaySession } from "./gateway-client.js";
import { getProviderCredential, saveProviderCredential } from "./auth/keyring.js";
import { resolveMcpHttpAuthToken } from "./chat/mcp-bridge.js";
import { loadMcpTokens, mcpTokenStorePath, setMcpToken } from "./chat/mcp-token-store.js";
import { OmegaConnectStore, type ConnectVendor } from "./connect/store.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";

function capture(): { stdout: { write(v: string): boolean }; text: () => string } {
  const buf: string[] = [];
  return { stdout: { write: (v: string) => (buf.push(v), true) }, text: () => buf.join("") };
}

function fakeKey(...parts: string[]): string {
  return parts.join("-");
}

describe("login/logout flag validation, interactive input safety, and MCP home repair", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-pr-b-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const makeIo = (extra: Partial<AuthCommandIo> = {}): AuthCommandIo => ({
    stdout: capture().stdout,
    stderr: capture().stdout,
    env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
    store: new OmegaConnectStore({ dir: home }),
    workspaceRoot: home,
    isTty: false,
    ...extra,
  });

  it("rejects unknown login flags on auth login without falling back to Anthropic or calling fetch", async () => {
    const out = capture();
    const err = capture();
    const fetched: string[] = [];
    const code = await authCommand(
      ["login", "--anthropc", "--api-key", "--key", fakeKey("sk", "other", "vendor", "1234567890")],
      makeIo({
        stdout: out.stdout,
        stderr: err.stdout,
        fetch: (async (url: string | URL | Request) => {
          fetched.push(String(url));
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      }),
    );
    expect(code).toBe(2);
    expect(fetched).toEqual([]);
    expect(err.text()).toContain("Unknown login option");
    const cfg = await new OmegaConnectStore({ dir: home }).load();
    expect(cfg.credentials.anthropic).toBeUndefined();
  });

  it("re-prompts without echoing when a hex, UUID, or dashed key is pasted at setup or login choice prompts", async () => {
    const hexKey = ["a1b2c3d4", "e5f60718", "293a4b5c", "6d7e8f90"].join("");
    const uuidKey = fakeKey("550e8400", "e29b", "41d4", "a716", "446655440000");
    const dashedKey = fakeKey("acme", "live", "token", "9f8e", "7d6c", "5b4a");

    // Setup prompt: paste hex key, then pick skip.
    const setupOut = capture();
    const setupErr = capture();
    const setupAnswers = [hexKey, "skip"];
    const setupCode = await setupCommand([], {
      ...makeIo({ stdout: setupOut.stdout, stderr: setupErr.stdout, isTty: true }),
      prompt: async () => setupAnswers.shift() ?? "",
    });
    expect(setupCode).toBe(0);
    expect(setupOut.text()).toContain("looks like an API key");
    expect(`${setupOut.text()}${setupErr.text()}`).not.toContain(hexKey);

    // Login picker: paste UUID key, then dashed key, then empty exit.
    const loginOut = capture();
    const loginErr = capture();
    const loginAnswers = [uuidKey, dashedKey, ""];
    const loginCode = await loginCommand([], {
      ...makeIo({ stdout: loginOut.stdout, stderr: loginErr.stdout, isTty: true }),
      prompt: async () => loginAnswers.shift() ?? "",
    });
    expect(loginCode).toBe(0);
    expect(loginOut.text()).toContain("looks like an API key");
    expect(`${loginOut.text()}${loginErr.text()}`).not.toContain(uuidKey);
    expect(`${loginOut.text()}${loginErr.text()}`).not.toContain(dashedKey);

    // Unknown non-key vendor in setup never echoes raw input either.
    const badOut = capture();
    const badErr = capture();
    const badCode = await setupCommand([], {
      ...makeIo({ stdout: badOut.stdout, stderr: badErr.stdout, isTty: true }),
      prompt: async () => "totally-unrecognized-word",
    });
    expect(badCode).toBe(2);
    expect(badErr.text()).toContain("Unknown vendor");
    expect(`${badOut.text()}${badErr.text()}`).not.toContain("totally-unrecognized-word");
  });

  it("honors positional vendor names on omega setup / omega connect without asking Configure which?", async () => {
    const out = capture();
    const err = capture();
    const prompts: Array<{ q: string; masked?: boolean }> = [];
    const key = fakeKey("sk", "openai", "positional", "setup", "123456");
    const code = await setupCommand(["openai"], {
      ...makeIo({ stdout: out.stdout, stderr: err.stdout, isTty: true }),
      prompt: async (q, opts) => {
        prompts.push({ q, ...(opts?.masked !== undefined ? { masked: opts.masked } : {}) });
        return key;
      },
      fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
    });
    expect(code).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.q).toContain("openai API key");
    expect(prompts[0]!.masked).toBe(true);
    expect(out.text()).toContain("Stored openai API key");
    expect(`${out.text()}${err.text()}`).not.toContain(key);
  });

  it("repairs an owner-owned 0755 OMEGA_HOME only when mcp-tokens.json is absent, keeping strict refusal on existing stores and saves", () => {
    if (process.platform === "win32") return;
    const looseHome = path.join(home, "loose-home");
    mkdirSync(looseHome, { recursive: true });
    chmodSync(looseHome, 0o755);
    const env = { OMEGA_HOME: looseHome } as NodeJS.ProcessEnv;

    const token = resolveMcpHttpAuthToken(
      { name: "docs", transport: "http", url: "https://mcp.example.com" },
      env,
      () => undefined,
    );
    expect(token).toBeUndefined();
    expect(loadMcpTokens(env).size).toBe(0);
    expect(statSync(looseHome).mode & 0o777).toBe(0o700);
    expect(mcpTokenStorePath(env)).toBe(path.join(looseHome, "mcp-tokens.json"));

    // An existing store in a loosely-permissioned home is still refused, not repaired.
    const existingHome = path.join(home, "existing-loose-home");
    mkdirSync(existingHome, { recursive: true, mode: 0o700 });
    const existingEnv = { OMEGA_HOME: existingHome } as NodeJS.ProcessEnv;
    setMcpToken(
      {
        server: "docs",
        accessToken: new RedactedSecret(fakeKey("tok", "mcp", "existing", "123456")),
        tokenUrl: "https://auth.example.com/oauth/token",
        clientId: "omega-test-client",
        updatedAt: new Date().toISOString(),
        source: "login",
      },
      existingEnv,
    );
    chmodSync(existingHome, 0o755);
    expect(() => loadMcpTokens(existingEnv)).toThrow();
    expect(statSync(existingHome).mode & 0o777).toBe(0o755);
    expect(() =>
      setMcpToken(
        {
          server: "docs",
          accessToken: new RedactedSecret(fakeKey("tok", "mcp", "second", "654321")),
          tokenUrl: "https://auth.example.com/oauth/token",
          clientId: "omega-test-client",
          updatedAt: new Date().toISOString(),
          source: "login",
        },
        existingEnv,
      ),
    ).toThrow();
  });

  it("handles omega auth logout with no vendor, unknown flags, custom provider ids, config-declared OAuth providers, gateway, and --all cleanly", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(
        fakeKey("sk", "openai", "logout", "test", "123456"),
        "openai-apiKey",
      ),
    });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(
        fakeKey("sk", "ant", "logout", "test", "12345678"),
        "anthropic-apiKey",
      ),
    });
    // Also add a config-declared OAuth provider stored in connect.json.
    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        oauthProviders: {
          "corp-sso": {
            label: "Corp SSO",
            authorizeUrl: "https://sso.example.com/authorize",
            tokenUrl: "https://sso.example.com/token",
            clientId: "corp-client",
          },
        },
      }),
    );
    await store.setCredential({
      vendor: "corp-sso" as ConnectVendor,
      authMode: "oauth",
      secret: new RedactedSecret(fakeKey("tok", "corp", "sso", "oauth", "9999"), "corp-sso-oauth"),
    });

    // Interactive no vendor: lists stored credentials (including config-declared OAuth) without removing Anthropic.
    const bareErr = capture();
    const bareCode = await authCommand(["logout"], makeIo({ stderr: bareErr.stdout, isTty: true }));
    expect(bareCode).toBe(2);
    expect(bareErr.text()).toContain("openai");
    expect(bareErr.text()).toContain("corp-sso");
    expect(bareErr.text()).toContain("--all");
    expect(bareErr.text()).toContain("omega providers remove");
    expect((await store.load()).credentials.anthropic).toBeDefined();

    // Unknown flag: exits 2 without modifying credentials.
    const flagErr = capture();
    const flagCode = await authCommand(["logout", "--opneai"], makeIo({ stderr: flagErr.stdout }));
    expect(flagCode).toBe(2);
    expect(flagErr.text()).toContain("Unknown logout option");
    expect((await store.load()).credentials.anthropic).toBeDefined();

    // Unknown vendor error shows logout example, never login `--key <value>`.
    const unknownErr = capture();
    const unknownCode = await authCommand(
      ["logout", "opneai"],
      makeIo({ stderr: unknownErr.stdout }),
    );
    expect(unknownCode).toBe(2);
    expect(unknownErr.text()).toContain("omega auth logout");
    expect(unknownErr.text()).not.toContain("--key <value>");

    // Custom provider in models.json directs to `omega providers remove`.
    const addOut = capture();
    expect(
      await providersRegistryCommand(
        ["add", "--openai-compatible", "http://127.0.0.1:8000/v1", "--id", "my-vllm", "--keyless"],
        {
          stdout: addOut.stdout,
          stderr: addOut.stdout,
          env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
          cwd: home,
        },
      ),
    ).toBe(0);
    const customErr = capture();
    const customCode = await authCommand(
      ["logout", "my-vllm"],
      makeIo({ stderr: customErr.stdout }),
    );
    expect(customCode).toBe(2);
    expect(customErr.text()).toContain("omega providers remove my-vllm");

    // `omega auth logout gateway` revokes the gateway session on the server and removes stored gateway auth cleanly.
    const gwEnv = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: fakeKey("gw", "access", "token", "123456"),
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      gwEnv,
    );
    const gwLogoutCalls: Array<{ url: string; method?: string }> = [];
    const gwOut = capture();
    const gwCode = await authCommand(
      ["logout", "gateway"],
      makeIo({
        stdout: gwOut.stdout,
        env: gwEnv,
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          gwLogoutCalls.push({
            url: String(url),
            ...(init?.method ? { method: init.method } : {}),
          });
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      }),
    );
    expect(gwCode).toBe(0);
    expect(loadGatewayAuth(gwEnv)).toBeUndefined();
    expect(gwLogoutCalls).toEqual([
      { url: "https://gateway.example.com/v1/auth/logout", method: "POST" },
    ]);

    // --all clears all stored vendor credentials including config-declared OAuth providers and revokes gateway session.
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: fakeKey("gw", "all", "token", "654321"),
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      gwEnv,
    );
    const allLogoutCalls: Array<{ url: string; method?: string }> = [];
    const allOut = capture();
    const allCode = await authCommand(
      ["logout", "--all"],
      makeIo({
        stdout: allOut.stdout,
        env: gwEnv,
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          allLogoutCalls.push({
            url: String(url),
            ...(init?.method ? { method: init.method } : {}),
          });
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      }),
    );
    expect(allCode).toBe(0);
    expect(allOut.text()).toContain("openai");
    expect(allOut.text()).toContain("anthropic");
    expect(allOut.text()).toContain("corp-sso");
    expect(allOut.text()).toContain("gateway");
    expect(allLogoutCalls).toEqual([
      { url: "https://gateway.example.com/v1/auth/logout", method: "POST" },
    ]);
    expect(loadGatewayAuth(gwEnv)).toBeUndefined();
    const after = await store.load();
    expect(after.credentials.openai).toBeUndefined();
    expect(after.credentials.anthropic).toBeUndefined();
    expect(after.credentials["corp-sso" as ConnectVendor]).toBeUndefined();
  });

  it("reads --vendor=<name> on both omega login and omega auth login and refuses unknown or empty --vendor=", async () => {
    const store = new OmegaConnectStore({ dir: home });
    const openaiKey = fakeKey("openai", "eq", "vendor", "test", "123456");
    const hitUrls: string[] = [];
    const okFetch = (async (url: string | URL | Request) => {
      hitUrls.push(String(url));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const loginOut = capture();
    const loginErr = capture();
    const loginCode = await loginCommand(
      ["--vendor=openai", "--api-key", "--key", openaiKey],
      makeIo({ stdout: loginOut.stdout, stderr: loginErr.stdout, fetch: okFetch }),
    );
    expect(loginCode).toBe(0);
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe(openaiKey);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
    expect(hitUrls.every((u) => new URL(u).hostname !== "api.anthropic.com")).toBe(true);

    // Unknown --vendor=nosuch on omega login exits 2 and writes nothing.
    const badLoginErr = capture();
    const badLoginCode = await loginCommand(
      ["--vendor=nosuch", "--api-key", "--key", fakeKey("bad", "vendor", "key", "9999")],
      makeIo({ stderr: badLoginErr.stdout, fetch: okFetch }),
    );
    expect(badLoginCode).toBe(2);
    expect((await store.load()).credentials.anthropic).toBeUndefined();

    // `omega auth login --vendor=openai`, `--vendor=nosuch`, and `--vendor=` behave the same way.
    const authLoginKey = fakeKey("openai", "auth", "eq", "vendor", "7777");
    const authOut = capture();
    const authCode = await authCommand(
      ["login", "--vendor=openai", "--api-key", "--key", authLoginKey],
      makeIo({ stdout: authOut.stdout, fetch: okFetch }),
    );
    expect(authCode).toBe(0);
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe(authLoginKey);
    expect((await store.load()).credentials.anthropic).toBeUndefined();

    for (const badArg of ["--vendor=nosuch", "--vendor="]) {
      const err = capture();
      const code = await authCommand(
        ["login", badArg, "--api-key", "--key", fakeKey("bad", "auth", "key", "8888")],
        makeIo({ stderr: err.stdout, fetch: okFetch }),
      );
      expect(code).toBe(2);
      expect((await store.load()).credentials.anthropic).toBeUndefined();
    }
  });

  it("lists and removes custom auth.json credentials and providers.json custom endpoint keys on auth logout", async () => {
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    saveProviderCredential(
      {
        provider: "custom",
        label: "Custom Provider",
        authMethod: "api_key",
        accessToken: fakeKey("custom", "keyring", "tok", "123456"),
        baseUrl: "https://custom.example.com/v1",
      },
      env,
    );
    const provStore = new OmegaProviderStore({ dir: home, env });
    await provStore.addAccount({
      providerId: "corp-endpoint",
      label: "Corp Endpoint key",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret(
          fakeKey("corp", "endpoint", "key", "9999"),
          "corp-endpoint-api-key",
        ),
      },
      makeDefault: true,
    });

    const bareErr = capture();
    const bareCode = await authCommand(
      ["logout"],
      makeIo({ stderr: bareErr.stdout, env, isTty: true }),
    );
    expect(bareCode).toBe(2);
    expect(bareErr.text()).toContain("custom");
    expect(bareErr.text()).toContain("corp-endpoint");

    const allOut = capture();
    const allCode = await authCommand(["logout", "--all"], makeIo({ stdout: allOut.stdout, env }));
    expect(allCode).toBe(0);
    expect(allOut.text()).toContain("custom");
    expect(allOut.text()).toContain("corp-endpoint");
    expect(getProviderCredential("custom", env)).toBeUndefined();
    const remainingAccounts = (await provStore.list()).accounts.filter(
      (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1",
    );
    expect(remainingAccounts).toHaveLength(0);
  });

  it("routes omega logout with vendor args or --all to auth logout while keeping bare/json/help/yes/gateway on gateway logout", () => {
    expect(shouldRouteLogoutToAuth([])).toBe(false);
    expect(shouldRouteLogoutToAuth(["--json"])).toBe(false);
    expect(shouldRouteLogoutToAuth(["--help"])).toBe(false);
    expect(shouldRouteLogoutToAuth(["-h"])).toBe(false);
    expect(shouldRouteLogoutToAuth(["--yes"])).toBe(false);
    expect(shouldRouteLogoutToAuth(["-y"])).toBe(false);
    expect(shouldRouteLogoutToAuth(["gateway"])).toBe(false);
    expect(shouldRouteLogoutToAuth(["gateway", "--yes", "--json"])).toBe(false);
    expect(shouldRouteLogoutToAuth(["openai"])).toBe(true);
    expect(shouldRouteLogoutToAuth(["--openai"])).toBe(true);
    expect(shouldRouteLogoutToAuth(["--all"])).toBe(true);
    expect(shouldRouteLogoutToAuth(["--claude-token"])).toBe(true);
  });

  it("does not print Backend ready or internal secret(...) repr when saving a key against a custom base URL", async () => {
    const out = capture();
    const err = capture();
    const proxyKey = fakeKey("sk", "proxy", "custom", "url", "1234567890");
    const urls: string[] = [];
    const code = await loginCommand(["openai", "--api-key", "--key", proxyKey], {
      ...makeIo({
        stdout: out.stdout,
        stderr: err.stdout,
        env: { OMEGA_HOME: home, OPENAI_BASE_URL: "http://127.0.0.1:9999/v1" } as NodeJS.ProcessEnv,
        fetch: (async (url: string | URL | Request) => {
          urls.push(String(url));
          return new Response("{}", { status: 401 });
        }) as typeof fetch,
      }),
    });
    expect(code).toBe(0);
    expect(urls).toEqual([]);
    expect(out.text()).toContain("saved unverified");
    expect(out.text()).not.toContain("Backend ready");
    expect(out.text()).not.toContain("secret(");
    expect(out.text()).toContain("ending in …7890");
    expect(out.text()).not.toContain(proxyKey);
  });

  it("supports --key-stdin on omega auth login / omega login and masked TTY prompt on providers add --key-stdin", async () => {
    const pipedKey = fakeKey("sk", "openai", "piped", "stdin", "key", "4321");
    const out = capture();
    const code = await authCommand(["login", "--openai", "--api-key", "--key-stdin"], {
      ...makeIo({
        stdout: out.stdout,
        readStdin: async () => `${pipedKey}\n`,
        fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      }),
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("Stored openai API key");
    expect(out.text()).not.toContain(pipedKey);
    expect(
      (await new OmegaConnectStore({ dir: home }).load()).credentials.openai?.secret.reveal(),
    ).toBe(pipedKey);

    // models-registry-command: --key-stdin on a TTY uses masked prompt instead of raw unprompted stdin read.
    const regOut = capture();
    const regPrompts: Array<{ q: string; masked?: boolean }> = [];
    const customKey = fakeKey("sk", "custom", "tty", "key", "9876543210");
    const regCode = await providersRegistryCommand(
      [
        "add",
        "--openai-compatible",
        "https://llm.example.com/v1",
        "--id",
        "corp-llm",
        "--key-stdin",
      ],
      {
        stdout: regOut.stdout,
        stderr: regOut.stdout,
        env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
        cwd: home,
        store: new OmegaProviderStore({ dir: home }),
        isTty: true,
        prompt: async (q, opts) => {
          regPrompts.push({ q, ...(opts?.masked !== undefined ? { masked: opts.masked } : {}) });
          return customKey;
        },
      },
    );
    expect(regCode).toBe(0);
    expect(regPrompts).toHaveLength(1);
    expect(regPrompts[0]!.masked).toBe(true);
    expect(regOut.text()).toContain("Added provider corp-llm");
    expect(regOut.text()).not.toContain(customKey);

    // providers-command: --key-stdin on a TTY uses masked prompt too.
    const provOut = capture();
    const provPrompts: Array<{ q: string; masked?: boolean }> = [];
    const provCode = await providersCommand(["add", "openai", "--key-stdin"], {
      stdout: provOut.stdout,
      stderr: provOut.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaProviderStore({ dir: home }),
      isTty: true,
      prompt: async (q, opts) => {
        provPrompts.push({ q, ...(opts?.masked !== undefined ? { masked: opts.masked } : {}) });
        return fakeKey("sk", "prov", "tty", "key", "1122334455");
      },
    });
    expect(provCode).toBe(0);
    expect(provPrompts).toHaveLength(1);
    expect(provPrompts[0]!.masked).toBe(true);
  });

  it("offers custom OpenAI-compatible endpoint setup with masked key prompt and rejects pasted key at Provider id", async () => {
    const out = capture();
    const err = capture();
    const accidentallyPastedKey = fakeKey("sk", "pasted", "into", "id", "1122334455");
    const guidedKey = fakeKey("sk", "guided", "custom", "key", "55667788");
    const answers = [
      "6",
      "https://proxy.example.com/v1",
      accidentallyPastedKey,
      "my-proxy",
      guidedKey,
    ];
    const maskedFlags: Array<boolean | undefined> = [];
    const code = await loginCommand([], {
      ...makeIo({ stdout: out.stdout, stderr: err.stdout, isTty: true }),
      prompt: async (_q, opts) => {
        maskedFlags.push(opts?.masked);
        return answers.shift() ?? "";
      },
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("Custom OpenAI-compatible endpoint");
    expect(out.text()).toContain("looks like an API key");
    expect(out.text()).toContain("Added provider my-proxy");
    expect(maskedFlags[4]).toBe(true);
    expect(`${out.text()}${err.text()}`).not.toContain(accidentallyPastedKey);
    expect(`${out.text()}${err.text()}`).not.toContain(guidedKey);
  });

  it("hints `omega auth status` / `omega auth logout` on `omega login status` and avoids `--key <value>` in example", async () => {
    const err = capture();
    const code = await loginCommand(["status"], makeIo({ stderr: err.stdout }));
    expect(code).toBe(2);
    expect(err.text()).toContain("Did you mean `omega auth status`?");
    expect(err.text()).not.toContain("--key <value>");
    expect(err.text()).toContain("omega providers add");
  });

  it("removes only the gateway entry from auth.json on `auth logout gateway` and `omega logout`, preserving openai and custom keys", async () => {
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    const openaiKey = fakeKey("openai", "keep", "in", "keyring", "1111");
    const customKey = fakeKey("custom", "keep", "in", "keyring", "2222");
    saveProviderCredential(
      { provider: "openai", authMethod: "api_key", accessToken: openaiKey },
      env,
    );
    saveProviderCredential(
      { provider: "custom", authMethod: "api_key", accessToken: customKey },
      env,
    );
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: fakeKey("gw", "only", "token", "3333"),
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      env,
    );
    expect(loadGatewayAuth(env)).toBeDefined();
    expect(getProviderCredential("openai", env)?.accessToken).toBe(openaiKey);
    expect(getProviderCredential("custom", env)?.accessToken).toBe(customKey);

    const okFetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const authOut = capture();
    const authErr = capture();
    const authCode = await authCommand(
      ["logout", "gateway"],
      makeIo({ stdout: authOut.stdout, stderr: authErr.stdout, env, fetch: okFetch }),
    );
    expect(authCode).toBe(0);
    expect(authOut.text()).toContain("Removed stored credentials for: gateway.");
    expect(authErr.text()).toBe("");
    expect(loadGatewayAuth(env)).toBeUndefined();
    expect(getProviderCredential("openai", env)?.accessToken).toBe(openaiKey);
    expect(getProviderCredential("custom", env)?.accessToken).toBe(customKey);

    // Same guarantee for `omega logout` / `omega logout gateway` (`gatewayLogoutCommand`).
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: fakeKey("gw", "only", "token", "4444"),
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      env,
    );
    const gwOut = capture();
    const gwErr = capture();
    const gwCode = await gatewayLogoutCommand(["gateway"], {
      stdout: gwOut.stdout,
      stderr: gwErr.stdout,
      env,
      fetchImpl: okFetch,
    });
    expect(gwCode).toBe(0);
    expect(gwErr.text()).toBe("");
    expect(loadGatewayAuth(env)).toBeUndefined();
    expect(getProviderCredential("openai", env)?.accessToken).toBe(openaiKey);
    expect(getProviderCredential("custom", env)?.accessToken).toBe(customKey);
  });

  it("removes only the custom keyring entry on `omega auth logout custom` and reports when absent", async () => {
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    const openaiKey = fakeKey("openai", "stay", "custom", "test", "1111");
    const customKey = fakeKey("custom", "remove", "only", "test", "2222");
    saveProviderCredential(
      { provider: "openai", authMethod: "api_key", accessToken: openaiKey },
      env,
    );
    saveProviderCredential(
      { provider: "custom", authMethod: "api_key", accessToken: customKey },
      env,
    );

    const out1 = capture();
    const err1 = capture();
    const code1 = await authCommand(
      ["logout", "custom"],
      makeIo({ stdout: out1.stdout, stderr: err1.stdout, env }),
    );
    expect(code1).toBe(0);
    expect(out1.text()).toContain("Removed stored credentials for: custom.");
    expect(getProviderCredential("custom", env)).toBeUndefined();
    expect(getProviderCredential("openai", env)?.accessToken).toBe(openaiKey);

    const out2 = capture();
    const code2 = await authCommand(["logout", "custom"], makeIo({ stdout: out2.stdout, env }));
    expect(code2).toBe(0);
    expect(out2.text()).toContain("No custom credential stored; nothing removed.");
  });

  it("reports store errors and exits non-zero when providers.json is unreadable/damaged or home is unwritable", async () => {
    const provStore = new OmegaProviderStore({ dir: home });
    await provStore.addAccount({
      providerId: "mistral",
      label: "Mistral",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret(
          fakeKey("mistral", "secret", "store", "123456"),
          "mistral-api-key",
        ),
      },
      makeDefault: true,
    });

    // Mode 0644 on providers.json: --all and bare logout must name providers.json and exit non-zero.
    chmodSync(provStore.file, 0o644);
    try {
      const allOut = capture();
      const allErr = capture();
      const allCode = await authCommand(
        ["logout", "--all"],
        makeIo({ stdout: allOut.stdout, stderr: allErr.stdout }),
      );
      expect(allCode).not.toBe(0);
      expect(allOut.text()).not.toContain("No stored credentials; nothing removed.");
      expect(allErr.text()).toContain("providers.json");

      const bareOut = capture();
      const bareErr = capture();
      const bareCode = await authCommand(
        ["logout"],
        makeIo({ stdout: bareOut.stdout, stderr: bareErr.stdout }),
      );
      expect(bareCode).toBe(1);
      expect(bareErr.text()).not.toContain("No stored vendor credentials found.");
      expect(bareErr.text()).toContain("providers.json");
    } finally {
      chmodSync(provStore.file, 0o600);
    }

    // Malformed JSON in providers.json: --all and bare logout must fail closed and name providers.json.
    writeFileSync(provStore.file, "{not-json", { mode: 0o600 });
    const badAllOut = capture();
    const badAllErr = capture();
    const badAllCode = await authCommand(
      ["logout", "--all"],
      makeIo({ stdout: badAllOut.stdout, stderr: badAllErr.stdout }),
    );
    expect(badAllCode).not.toBe(0);
    expect(badAllOut.text()).not.toContain("No stored credentials; nothing removed.");
    expect(badAllErr.text()).toContain("providers.json");

    const badBareErr = capture();
    const badBareCode = await authCommand(
      ["logout"],
      makeIo({ stderr: badBareErr.stdout, isTty: true }),
    );
    expect(badBareCode).toBe(1);
    expect(badBareErr.text()).not.toContain("No stored vendor credentials found.");
    expect(badBareErr.text()).toContain("providers.json");

    // Unwritable home on `omega auth logout gateway`: must name auth.json and exit non-zero.
    const roHome = path.join(home, "ro-home");
    mkdirSync(roHome, { recursive: true, mode: 0o700 });
    const roEnv = { OMEGA_HOME: roHome } as NodeJS.ProcessEnv;
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: fakeKey("gw", "ro", "token", "7777"),
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      roEnv,
    );
    chmodSync(roHome, 0o500);
    try {
      const roOut = capture();
      const roErr = capture();
      const roCode = await authCommand(
        ["logout", "gateway"],
        makeIo({
          stdout: roOut.stdout,
          stderr: roErr.stdout,
          env: roEnv,
          store: new OmegaConnectStore({ dir: roHome }),
          fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
        }),
      );
      expect(roCode).not.toBe(0);
      expect(roOut.text()).not.toContain("No gateway credential stored; nothing removed.");
      expect(roErr.text()).toContain("auth.json");
    } finally {
      chmodSync(roHome, 0o700);
    }
  });

  it("warns when remote gateway session revocation fails and enforces a short timeout on hanging servers", async () => {
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    const failFetch = (async () => new Response("error", { status: 500 })) as typeof fetch;

    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: fakeKey("gw", "warn", "token", "8888"),
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      env,
    );
    const out1 = capture();
    const err1 = capture();
    const code1 = await authCommand(
      ["logout", "gateway"],
      makeIo({ stdout: out1.stdout, stderr: err1.stdout, env, fetch: failFetch }),
    );
    expect(code1).toBe(0);
    expect(out1.text()).toContain("Removed stored credentials for: gateway.");
    expect(err1.text()).toContain("remote session revocation failed");
    expect(loadGatewayAuth(env)).toBeUndefined();

    // Same warning on `omega logout --all` and `gatewayLogoutCommand`.
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: fakeKey("gw", "warn", "all", "9999"),
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      env,
    );
    const out2 = capture();
    const err2 = capture();
    const code2 = await authCommand(
      ["logout", "--all"],
      makeIo({ stdout: out2.stdout, stderr: err2.stdout, env, fetch: failFetch }),
    );
    expect(code2).toBe(0);
    expect(out2.text()).toContain("gateway");
    expect(err2.text()).toContain("remote session revocation failed");
    expect(loadGatewayAuth(env)).toBeUndefined();

    // Hanging server times out promptly instead of waiting indefinitely.
    const started = Date.now();
    const revoked = await logoutGatewaySession({
      gatewayUrl: "https://gateway.example.com",
      accessToken: fakeKey("gw", "hang", "token", "0000"),
      timeoutMs: 50,
      fetchImpl: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
    });
    expect(revoked).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("surfaces damaged or unreadable auth.json on logout --all, bare logout, logout gateway, and omega logout", async () => {
    const scenarios = ["malformed-json", "unreadable-000"] as const;
    for (const scenario of scenarios) {
      const subHome = path.join(home, `bad-auth-${scenario}`);
      mkdirSync(subHome, { recursive: true, mode: 0o700 });
      const subEnv = { OMEGA_HOME: subHome } as NodeJS.ProcessEnv;
      const subStore = new OmegaConnectStore({ dir: subHome });
      const authPath = path.join(subHome, "auth.json");

      // Plant a gateway session and an OpenAI key in auth.json.
      saveGatewayAuth(
        {
          gatewayUrl: "https://gateway.example.com",
          authMode: "device",
          accessToken: fakeKey("gw", scenario, "tok", "1111"),
          savedAt: new Date().toISOString(),
          user: { id: "u1", email: "user@example.com", name: "User" },
          org: { id: "o1", name: "Org", plan: "pro" },
        },
        subEnv,
      );
      saveProviderCredential(
        {
          provider: "openai",
          label: "OpenAI",
          authMethod: "api_key",
          accessToken: fakeKey("openai", scenario, "tok", "2222"),
        },
        subEnv,
      );

      if (scenario === "malformed-json") {
        // Cut off the trailing bytes so the file is damaged JSON while keys remain inside.
        const raw = readFileSync(authPath, "utf8");
        writeFileSync(authPath, raw.slice(0, Math.max(10, raw.length - 12)), {
          encoding: "utf8",
          mode: 0o600,
        });
      } else {
        chmodSync(authPath, 0o000);
      }

      try {
        // Non-logout quiet readers must preserve their existing fallback behavior.
        expect(loadGatewayAuth(subEnv)).toBeUndefined();
        expect(getProviderCredential("openai", subEnv)).toBeUndefined();

        // 1. `omega auth logout --all` (no other stores populated) must report auth.json and exit 1.
        const allOut = capture();
        const allErr = capture();
        const allCode = await authCommand(
          ["logout", "--all"],
          makeIo({ stdout: allOut.stdout, stderr: allErr.stdout, env: subEnv, store: subStore }),
        );
        expect(allCode).toBe(1);
        expect(allOut.text()).not.toContain("No stored credentials; nothing removed.");
        expect(allErr.text()).toContain("Could not read auth store");
        expect(allErr.text()).toContain("auth.json");

        // 2. Bare `omega auth logout` must report auth.json and exit 1 without saying none found.
        const bareErr = capture();
        const bareCode = await authCommand(
          ["logout"],
          makeIo({ stderr: bareErr.stdout, env: subEnv, store: subStore }),
        );
        expect(bareCode).toBe(1);
        expect(bareErr.text()).not.toContain("No stored vendor credentials found.");
        expect(bareErr.text()).toContain("Could not read auth store");
        expect(bareErr.text()).toContain("auth.json");

        // 3. `omega auth logout gateway` must report auth.json and exit 1.
        const gwOut = capture();
        const gwErr = capture();
        const gwCode = await authCommand(
          ["logout", "gateway"],
          makeIo({ stdout: gwOut.stdout, stderr: gwErr.stdout, env: subEnv, store: subStore }),
        );
        expect(gwCode).toBe(1);
        expect(gwOut.text()).not.toContain("No gateway credential stored; nothing removed.");
        expect(gwErr.text()).toContain("Could not read auth store");
        expect(gwErr.text()).toContain("auth.json");

        // 4. `omega logout` and `omega logout --json` must also report auth.json and exit 1.
        const topOut = capture();
        const topErr = capture();
        const topCode = await gatewayLogoutCommand([], {
          stdout: topOut.stdout,
          stderr: topErr.stdout,
          env: subEnv,
        });
        expect(topCode).toBe(1);
        expect(topOut.text()).not.toContain("Not currently logged in");
        expect(topErr.text()).toContain("Could not read auth store");
        expect(topErr.text()).toContain("auth.json");

        const topJsonOut = capture();
        const topJsonCode = await gatewayLogoutCommand(["--json"], {
          stdout: topJsonOut.stdout,
          env: subEnv,
        });
        expect(topJsonCode).toBe(1);
        expect(JSON.parse(topJsonOut.text())).toMatchObject({ ok: false, loggedOut: false });
        expect(topJsonOut.text()).toContain("auth.json");

        // 5. `omega auth logout --all` with a Groq key in connect.json removes Groq AND still reports auth.json + exits 1.
        await subStore.setCredential({
          vendor: "groq",
          authMode: "apiKey",
          secret: new RedactedSecret(fakeKey("groq", scenario, "tok", "3333"), "groq-apiKey"),
        });
        const mixedOut = capture();
        const mixedErr = capture();
        const mixedCode = await authCommand(
          ["logout", "--all"],
          makeIo({
            stdout: mixedOut.stdout,
            stderr: mixedErr.stdout,
            env: subEnv,
            store: subStore,
          }),
        );
        expect(mixedCode).toBe(1);
        expect(mixedOut.text()).toContain("Removed stored credentials for: groq.");
        expect(mixedErr.text()).toContain("Could not read auth store");
        expect(mixedErr.text()).toContain("auth.json");
        expect((await subStore.load()).credentials.groq).toBeUndefined();
        // 6. Single-vendor `omega auth logout openai` must also report auth.json and exit 1.
        const openaiOut = capture();
        const openaiErr = capture();
        const openaiCode = await authCommand(
          ["logout", "openai"],
          makeIo({
            stdout: openaiOut.stdout,
            stderr: openaiErr.stdout,
            env: subEnv,
            store: subStore,
          }),
        );
        expect(openaiCode).toBe(1);
        expect(openaiOut.text()).not.toContain("No openai credential stored; nothing removed.");
        expect(openaiErr.text()).toContain("Could not read auth store");
        expect(openaiErr.text()).toContain("auth.json");
      } finally {
        chmodSync(authPath, 0o600);
      }
    }
  });

  it("never leaks secret bytes from JSON parser text when credential stores are damaged", async () => {
    const sentinel = fakeKey("sk", "MARKkro", "sentinel", "9876543210");
    const secretFragments = [
      sentinel,
      "MARKkro",
      "sentinel",
      sentinel.slice(0, 7),
      "Unexpected token",
    ];
    const damagedPayloads = [`{"version": 1, "accessToken": ${sentinel}}`, sentinel];

    for (let idx = 0; idx < damagedPayloads.length; idx += 1) {
      const subHome = path.join(home, `damaged-secret-${idx}`);
      mkdirSync(subHome, { recursive: true, mode: 0o700 });
      const subEnv = { OMEGA_HOME: subHome } as NodeJS.ProcessEnv;
      const subStore = new OmegaConnectStore({ dir: subHome });
      const authPath = path.join(subHome, "auth.json");
      writeFileSync(authPath, damagedPayloads[idx]!, { encoding: "utf8", mode: 0o600 });

      const assertNoLeak = (text: string, expectedFile: string): void => {
        expect(text).toMatch(/not valid JSON|invalid JSON/i);
        expect(text).toContain(expectedFile);
        for (const frag of secretFragments) {
          expect(text).not.toContain(frag);
        }
      };

      const allOut = capture();
      const allErr = capture();
      expect(
        await authCommand(
          ["logout", "--all"],
          makeIo({ stdout: allOut.stdout, stderr: allErr.stdout, env: subEnv, store: subStore }),
        ),
      ).toBe(1);
      assertNoLeak(allErr.text(), "auth.json");
      expect(allOut.text()).not.toContain("No stored credentials; nothing removed.");

      const bareErr = capture();
      expect(
        await authCommand(
          ["logout"],
          makeIo({ stderr: bareErr.stdout, env: subEnv, store: subStore }),
        ),
      ).toBe(1);
      assertNoLeak(bareErr.text(), "auth.json");

      const gwErr = capture();
      expect(
        await authCommand(
          ["logout", "gateway"],
          makeIo({ stderr: gwErr.stdout, env: subEnv, store: subStore }),
        ),
      ).toBe(1);
      assertNoLeak(gwErr.text(), "auth.json");

      const customErr = capture();
      expect(
        await authCommand(
          ["logout", "custom"],
          makeIo({ stderr: customErr.stdout, env: subEnv, store: subStore }),
        ),
      ).toBe(1);
      assertNoLeak(customErr.text(), "auth.json");

      const openaiOut = capture();
      const openaiErr = capture();
      expect(
        await authCommand(
          ["logout", "openai"],
          makeIo({
            stdout: openaiOut.stdout,
            stderr: openaiErr.stdout,
            env: subEnv,
            store: subStore,
          }),
        ),
      ).toBe(1);
      expect(openaiOut.text()).not.toContain("No openai credential stored; nothing removed.");
      assertNoLeak(openaiErr.text(), "auth.json");

      const topErr = capture();
      expect(
        await gatewayLogoutCommand([], {
          stdout: capture().stdout,
          stderr: topErr.stdout,
          env: subEnv,
        }),
      ).toBe(1);
      assertNoLeak(topErr.text(), "auth.json");

      const topJsonOut = capture();
      expect(
        await gatewayLogoutCommand(["--json"], { stdout: topJsonOut.stdout, env: subEnv }),
      ).toBe(1);
      const parsedJson = JSON.parse(topJsonOut.text()) as {
        ok: boolean;
        loggedOut: boolean;
        error: string;
      };
      expect(parsedJson).toMatchObject({ ok: false, loggedOut: false });
      assertNoLeak(parsedJson.error, "auth.json");
      assertNoLeak(topJsonOut.text(), "auth.json");

      // Same protection when connect.json or providers.json has unquoted secret text.
      writeFileSync(subStore.file, damagedPayloads[idx]!, { encoding: "utf8", mode: 0o600 });
      writeFileSync(path.join(subHome, "providers.json"), damagedPayloads[idx]!, {
        encoding: "utf8",
        mode: 0o600,
      });
      const multiErr = capture();
      expect(
        await authCommand(
          ["logout", "openai"],
          makeIo({ stderr: multiErr.stdout, env: subEnv, store: subStore }),
        ),
      ).toBe(1);
      assertNoLeak(multiErr.text(), "connect.json");
      assertNoLeak(multiErr.text(), "providers.json");
      assertNoLeak(multiErr.text(), "auth.json");

      // Damaged connect.json must never leak key bytes on --claude-token or auth status (plain & --json).
      const claudeTopErr = capture();
      const claudeTopOut = capture();
      expect(
        await runCliLogoutCommand(["--claude-token", "--yes"], {
          stdout: claudeTopOut.stdout,
          stderr: claudeTopErr.stdout,
          env: subEnv,
        }),
      ).toBe(1);
      assertNoLeak(`${claudeTopOut.text()}${claudeTopErr.text()}`, "connect.json");

      const claudeAuthErr = capture();
      const claudeAuthOut = capture();
      expect(
        await authCommand(
          ["logout", "--claude-token", "--yes"],
          makeIo({
            stdout: claudeAuthOut.stdout,
            stderr: claudeAuthErr.stdout,
            env: subEnv,
            store: subStore,
          }),
        ),
      ).toBe(1);
      assertNoLeak(`${claudeAuthOut.text()}${claudeAuthErr.text()}`, "connect.json");

      const statusPlainOut = capture();
      const statusPlainErr = capture();
      expect(
        await authCommand(
          ["status"],
          makeIo({
            stdout: statusPlainOut.stdout,
            stderr: statusPlainErr.stdout,
            env: subEnv,
            store: subStore,
          }),
        ),
      ).toBe(1);
      assertNoLeak(`${statusPlainOut.text()}${statusPlainErr.text()}`, "connect.json");

      const statusJsonOut = capture();
      expect(
        await authCommand(
          ["status", "--json"],
          makeIo({ stdout: statusJsonOut.stdout, env: subEnv, store: subStore }),
        ),
      ).toBe(1);
      const parsedStatus = JSON.parse(statusJsonOut.text()) as { storeError?: string };
      expect(parsedStatus.storeError).toMatch(/not valid JSON|invalid JSON/i);
      assertNoLeak(statusJsonOut.text(), "connect.json");

      const fastPlainOut = capture();
      expect(
        runFastAuthStatus(["auth", "status"], {
          stdout: fastPlainOut.stdout,
          stderr: capture().stdout,
          env: subEnv,
        }),
      ).toBe(1);
      assertNoLeak(fastPlainOut.text(), "connect.json");

      const fastJsonOut = capture();
      expect(
        runFastAuthStatus(["auth", "status", "--json"], {
          stdout: fastJsonOut.stdout,
          stderr: capture().stdout,
          env: subEnv,
        }),
      ).toBe(1);
      expect((JSON.parse(fastJsonOut.text()) as { storeError?: string }).storeError).toMatch(
        /invalid JSON|not valid JSON/i,
      );
      assertNoLeak(fastJsonOut.text(), "connect.json");
    }
  });

  it("removes signed-out keys from .bak backups too so zero occurrences remain anywhere in HOME", async () => {
    const collectAllFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectAllFiles(full));
        } else if (entry.isFile()) {
          files.push(full);
        }
      }
      return files;
    };
    const assertSecretAbsentFromDisk = (dir: string, secret: string): void => {
      for (const file of collectAllFiles(dir)) {
        const content = readFileSync(file, "utf8");
        expect(content, `secret lingered in ${file}`).not.toContain(secret);
      }
    };

    // 1. Single-vendor `omega auth logout mistral` removes Mistral from providers.json AND providers.json.bak
    //    while keeping Groq and custom endpoints intact.
    const singleHome = path.join(home, "bak-single");
    mkdirSync(singleHome, { recursive: true, mode: 0o700 });
    const singleEnv = { OMEGA_HOME: singleHome } as NodeJS.ProcessEnv;
    const singleProv = new OmegaProviderStore({ dir: singleHome });
    const mistralKey = fakeKey("mistral", "bak", "wipe", "11112222");
    const groqKey = fakeKey("groq", "bak", "keep", "33334444");
    writeFileSync(
      singleProv.file,
      `${JSON.stringify({ providers: [{ id: "local-endpoint", baseUrl: "http://127.0.0.1:9999/v1" }] }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await singleProv.addAccount({
      providerId: "mistral",
      label: "Mistral",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(mistralKey, "mistral-api-key") },
      makeDefault: true,
    });
    await singleProv.addAccount({
      providerId: "groq",
      label: "Groq",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(groqKey, "groq-api-key") },
      makeDefault: true,
    });
    // Simulate an older-version `providers.json.bak` snapshot containing `mistralKey` so we prove
    // logout scrubs legacy backups too (current writeNative never writes secrets to `.bak`).
    writeFileSync(`${singleProv.file}.bak`, readFileSync(singleProv.file, "utf8"), {
      encoding: "utf8",
      mode: 0o600,
    });
    expect(existsSync(`${singleProv.file}.bak`)).toBe(true);
    expect(readFileSync(`${singleProv.file}.bak`, "utf8")).toContain(mistralKey);

    expect(
      await authCommand(
        ["logout", "mistral"],
        makeIo({ env: singleEnv, store: new OmegaConnectStore({ dir: singleHome }) }),
      ),
    ).toBe(0);
    assertSecretAbsentFromDisk(singleHome, mistralKey);
    expect(readFileSync(singleProv.file, "utf8")).toContain(groqKey);
    expect(readFileSync(singleProv.file, "utf8")).toContain("local-endpoint");

    // 2. `omega auth logout --all` leaves zero bytes of any key across providers.json, connect.json,
    //    auth.json, and all of their .bak backups.
    const allHome = path.join(home, "bak-all");
    mkdirSync(allHome, { recursive: true, mode: 0o700 });
    const allEnv = { OMEGA_HOME: allHome } as NodeJS.ProcessEnv;
    const allStore = new OmegaConnectStore({ dir: allHome });
    const allProv = new OmegaProviderStore({ dir: allHome });
    const allConnectKey = fakeKey("openai", "all", "connect", "55556666");
    const allProvKey = fakeKey("mistral", "all", "prov", "77778888");
    const allGwKey = fakeKey("gw", "all", "auth", "99990000");
    await allStore.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(allConnectKey, "openai-apiKey"),
    });
    writeFileSync(`${allStore.file}.bak`, readFileSync(allStore.file, "utf8"), {
      encoding: "utf8",
      mode: 0o600,
    });
    await allProv.addAccount({
      providerId: "mistral",
      label: "Mistral",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(allProvKey, "mistral-api-key") },
    });
    writeFileSync(`${allProv.file}.bak`, readFileSync(allProv.file, "utf8"), {
      encoding: "utf8",
      mode: 0o600,
    });
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: allGwKey,
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      allEnv,
    );
    const allAuthPath = path.join(allHome, "auth.json");
    writeFileSync(`${allAuthPath}.bak`, readFileSync(allAuthPath, "utf8"), {
      encoding: "utf8",
      mode: 0o600,
    });

    expect(
      await authCommand(
        ["logout", "--all"],
        makeIo({
          env: allEnv,
          store: allStore,
          fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
        }),
      ),
    ).toBe(0);
    assertSecretAbsentFromDisk(allHome, allConnectKey);
    assertSecretAbsentFromDisk(allHome, allProvKey);
    assertSecretAbsentFromDisk(allHome, allGwKey);

    // 3. `omega logout`, `omega auth logout custom`, and `omega auth logout --claude-token --yes`
    //    also clean their .bak files, and unwritable backup cleanup fails closed naming the .bak file.
    const gwHome = path.join(home, "bak-gw");
    mkdirSync(gwHome, { recursive: true, mode: 0o700 });
    const gwEnv = { OMEGA_HOME: gwHome } as NodeJS.ProcessEnv;
    const gwToken = fakeKey("gw", "bak", "logout", "12121212");
    const customToken = fakeKey("custom", "bak", "logout", "34343434");
    saveProviderCredential(
      { provider: "custom", authMethod: "api_key", accessToken: customToken },
      gwEnv,
    );
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: gwToken,
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      gwEnv,
    );
    const gwAuthPath = path.join(gwHome, "auth.json");
    writeFileSync(`${gwAuthPath}.bak`, readFileSync(gwAuthPath, "utf8"), {
      encoding: "utf8",
      mode: 0o600,
    });
    expect(
      await gatewayLogoutCommand([], {
        stdout: capture().stdout,
        stderr: capture().stdout,
        env: gwEnv,
        fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      }),
    ).toBe(0);
    assertSecretAbsentFromDisk(gwHome, gwToken);
    expect(getProviderCredential("custom", gwEnv)?.accessToken).toBe(customToken);

    expect(
      await authCommand(
        ["logout", "custom"],
        makeIo({ env: gwEnv, store: new OmegaConnectStore({ dir: gwHome }) }),
      ),
    ).toBe(0);
    assertSecretAbsentFromDisk(gwHome, customToken);

    // Unwritable directory preventing auth.json.bak cleanup must name auth.json.bak and exit 1.
    const roBakHome = path.join(home, "bak-ro");
    mkdirSync(roBakHome, { recursive: true, mode: 0o700 });
    const roBakEnv = { OMEGA_HOME: roBakHome } as NodeJS.ProcessEnv;
    writeFileSync(
      path.join(roBakHome, "auth.json.bak"),
      JSON.stringify({ version: 1, accessToken: fakeKey("gw", "ro", "bak", "56565656") }),
      { encoding: "utf8", mode: 0o600 },
    );
    chmodSync(roBakHome, 0o500);
    try {
      const roErr = capture();
      expect(
        await gatewayLogoutCommand([], {
          stdout: capture().stdout,
          stderr: roErr.stdout,
          env: roBakEnv,
        }),
      ).toBe(1);
      expect(roErr.text()).toContain("auth.json.bak");
    } finally {
      chmodSync(roBakHome, 0o700);
    }
  });

  it("reads providers.json cleanly when prefixed with a UTF-8 BOM and warns before deleting invalid JSON", async () => {
    const bomHome = mkdtempSync(path.join(tmpdir(), "omega-providers-bom-"));
    try {
      const bomEnv = { OMEGA_HOME: bomHome } as NodeJS.ProcessEnv;
      const bomStore = new OmegaProviderStore({ env: bomEnv, dir: bomHome });
      const bomKey = fakeKey("mistral", "bom", "saved", "2026");
      await bomStore.addAccount({
        providerId: "mistral",
        label: "default",
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(bomKey) },
      });
      const raw = readFileSync(bomStore.file, "utf8");
      writeFileSync(bomStore.file, `\uFEFF${raw}`, { encoding: "utf8", mode: 0o600 });

      const listed = await bomStore.list();
      expect(listed.accounts.some((a) => a.providerId === "mistral")).toBe(true);

      writeFileSync(bomStore.file, "{not-valid-json", { encoding: "utf8", mode: 0o600 });
      await expect(bomStore.list()).rejects.toThrow(/not valid JSON.*saved provider credentials/i);

      // A top-level JSON array must also be refused rather than silently overwritten by addAccount.
      const arrayPayload = JSON.stringify(["unexpected-array-entry"]);
      writeFileSync(bomStore.file, arrayPayload, { encoding: "utf8", mode: 0o600 });
      await expect(
        bomStore.addAccount({
          providerId: "mistral",
          label: "after-array",
          authMethod: "api-key",
          material: { kind: "api-key", secret: new RedactedSecret(bomKey) },
        }),
      ).rejects.toThrow(/not valid JSON.*saved provider credentials/i);
      expect(readFileSync(bomStore.file, "utf8")).toBe(arrayPayload);
    } finally {
      rmSync(bomHome, { recursive: true, force: true });
    }
  });

  it("keeps 1.9.0 compatibility for non-interactive bare auth logout, --json, and ignored logout flags", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(fakeKey("sk", "ant", "compat", "11112222"), "anthropic-apiKey"),
    });
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(fakeKey("sk", "oai", "compat", "33334444"), "openai-apiKey"),
    });
    await store.setCredential({
      vendor: "groq",
      authMode: "apiKey",
      secret: new RedactedSecret(fakeKey("gsk", "groq", "compat", "55556666"), "groq-apiKey"),
    });

    // Non-interactive `omega auth logout` without a vendor removes anthropic (exit 0) with one stderr warning.
    const bareOut = capture();
    const bareErr = capture();
    expect(
      await authCommand(
        ["logout"],
        makeIo({ stdout: bareOut.stdout, stderr: bareErr.stdout, isTty: false }),
      ),
    ).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
    expect((await store.load()).credentials.openai).toBeDefined();
    expect(bareErr.text().trim().split("\n")).toHaveLength(1);
    expect(bareErr.text()).toMatch(/pass a vendor name/i);

    // `omega auth logout openai --json` accepts --json, removes the key, and exits 0.
    const jsonOut = capture();
    const jsonErr = capture();
    expect(
      await authCommand(
        ["logout", "openai", "--json"],
        makeIo({ stdout: jsonOut.stdout, stderr: jsonErr.stdout }),
      ),
    ).toBe(0);
    expect((await store.load()).credentials.openai).toBeUndefined();
    expect(jsonErr.text()).toBe("");

    // Extra unrecognized flags alongside an explicit vendor warn on stderr instead of exiting 2.
    const extraOut = capture();
    const extraErr = capture();
    expect(
      await authCommand(
        ["logout", "groq", "--quiet"],
        makeIo({ stdout: extraOut.stdout, stderr: extraErr.stdout }),
      ),
    ).toBe(0);
    expect((await store.load()).credentials.groq).toBeUndefined();
    expect(extraErr.text()).toMatch(/ignoring unrecognized logout option --quiet/i);

    // `omega auth logout --all` with an unknown flag must exit 2 and remove nothing.
    await store.setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(fakeKey("sk", "ant", "allflag", "77778888"), "anthropic-apiKey"),
    });
    const allBadErr = capture();
    expect(
      await authCommand(["logout", "--all", "--dry-run"], makeIo({ stderr: allBadErr.stdout })),
    ).toBe(2);
    expect(allBadErr.text()).toContain("Unknown logout option");
    expect((await store.load()).credentials.anthropic).toBeDefined();

    // `omega logout ""`, `omega logout --`, and `omega logout --quiet` stay on gateway logout (leaving anthropic intact).
    expect(shouldRouteLogoutToAuth([""])).toBe(false);
    expect(shouldRouteLogoutToAuth(["   "])).toBe(false);
    expect(shouldRouteLogoutToAuth(["--"])).toBe(false);
    expect(shouldRouteLogoutToAuth(["--quiet"])).toBe(false);

    const gwEnv = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    const seedGateway = (): void => {
      saveGatewayAuth(
        {
          gatewayUrl: "https://gateway.example.com",
          authMode: "device",
          accessToken: fakeKey("gw", "compat", "token", "998877"),
          savedAt: new Date().toISOString(),
          user: { id: "u1", email: "user@example.com", name: "User" },
          org: { id: "o1", name: "Org", plan: "pro" },
        },
        gwEnv,
      );
    };
    const stubFetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;

    for (const gwArgs of [[""], ["--"]] as const) {
      seedGateway();
      const out = capture();
      const err = capture();
      expect(
        await gatewayLogoutCommand(gwArgs, {
          stdout: out.stdout,
          stderr: err.stdout,
          env: gwEnv,
          isTty: false,
          fetchImpl: stubFetch,
        }),
      ).toBe(0);
      expect(loadGatewayAuth(gwEnv)).toBeUndefined();
      expect((await store.load()).credentials.anthropic).toBeDefined();
    }

    seedGateway();
    const quietOut = capture();
    const quietErr = capture();
    expect(
      await gatewayLogoutCommand(["--quiet"], {
        stdout: quietOut.stdout,
        stderr: quietErr.stdout,
        env: gwEnv,
        isTty: false,
        fetchImpl: stubFetch,
      }),
    ).toBe(0);
    expect(loadGatewayAuth(gwEnv)).toBeUndefined();
    expect((await store.load()).credentials.anthropic).toBeDefined();
    expect(quietErr.text()).toMatch(/ignoring unrecognized logout option --quiet/i);

    // An unknown flag carrying an arbitrary secret-like value without a known prefix must never echo the value.
    seedGateway();
    const secretVal = "opaquevalue998877665544";
    const secretFlagOut = capture();
    const secretFlagErr = capture();
    expect(
      await gatewayLogoutCommand([`--token=${secretVal}`], {
        stdout: secretFlagOut.stdout,
        stderr: secretFlagErr.stdout,
        env: gwEnv,
        isTty: false,
        fetchImpl: stubFetch,
      }),
    ).toBe(0);
    expect(secretFlagOut.text()).not.toContain(secretVal);
    expect(secretFlagErr.text()).not.toContain(secretVal);
    expect(secretFlagErr.text()).toContain("(not shown)");

    // Configured OAuth provider flags from providers.json route to auth logout.
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        version: 1,
        providers: {
          "corp-sso": {
            label: "Corp SSO",
            oauth: {
              authorizeUrl: "https://sso.example.com/authorize",
              tokenUrl: "https://sso.example.com/token",
              clientId: "corp-client",
            },
          },
        },
      }),
      { mode: 0o600 },
    );
    expect(shouldRouteLogoutToAuth(["--corp-sso"], gwEnv)).toBe(true);
    // A dash-prefixed word after `--` is not a vendor and stays on gateway logout.
    expect(shouldRouteLogoutToAuth(["--", "--quiet"], gwEnv)).toBe(false);
    expect(shouldRouteLogoutToAuth(["--", "openai"], gwEnv)).toBe(true);
  });
});
