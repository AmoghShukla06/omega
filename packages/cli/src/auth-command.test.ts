import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";
import { DEFAULT_MODELS, resolveConnectBackend } from "./connect/backend.js";
import { saveProviderCredential } from "./auth/keyring.js";
import { CLAUDE_CODE_DEFAULT_MODEL } from "./chat/claude-code-backend.js";
import { authCommand, loginCommand, loginViaOAuth, type AuthCommandIo } from "./auth-command.js";
import { setupCommand } from "./setup-command.js";

function capture(): { stdout: { write(v: string): boolean }; text: () => string } {
  const buf: string[] = [];
  return { stdout: { write: (v: string) => (buf.push(v), true) }, text: () => buf.join("") };
}

const ANTHRO_KEY = "sk-ant-api03-PASTEDKEYsecretvalue9999";

describe("omega auth (Mode C API-key spine)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-auth-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });
  function io(extra: Partial<AuthCommandIo> = {}): AuthCommandIo {
    return {
      stdout: capture().stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false,
      ...extra
    };
  }

  it("login --anthropic --key stores the key (redacted in output) and confirms a ready backend", async () => {
    const out = capture();
    const code = await authCommand(["login", "--anthropic", "--api-key", "--key", ANTHRO_KEY], {
      ...io(),
      stdout: out.stdout
    });
    expect(code).toBe(0);
    // The raw key is NEVER printed; only the redacted preview.
    expect(out.text()).not.toContain(ANTHRO_KEY);
    expect(out.text()).toContain("…9999");
    expect(out.text()).toContain("Backend ready: anthropic");

    // It persisted to the store, and round-trips as a RedactedSecret.
    const cfg = await new OmegaConnectStore({ dir: home }).load();
    expect(cfg.credentials.anthropic?.secret.reveal()).toBe(ANTHRO_KEY);
  });

  it("status redacts every secret and treats an Anthropic OAuth token as usable", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-OAUTHaccess7777", "anthropic-oauth"),
      source: "login",
      meta: { oauthFlow: "anthropic-pkce" }
    });
    const out = capture();
    await authCommand(["status"], { ...io(), stdout: out.stdout, locateClaudeCode: () => ({ ok: false, reason: "absent" }) });
    expect(out.text()).not.toContain("OAUTHaccess7777");
    expect(out.text()).toContain("…7777");
    expect(out.text()).not.toContain("not used, kept in quarantine");
  });

  it("status reports an env-var API key as an available (unstored) fallback", async () => {
    const out = capture();
    await authCommand(["status"], {
      ...io({ env: { ANTHROPIC_API_KEY: "sk-ant-api03-ENVKEY" } as NodeJS.ProcessEnv }),
      stdout: out.stdout
    });
    expect(out.text()).toContain("env ANTHROPIC_API_KEY");
    expect(out.text()).not.toContain("sk-ant-api03-ENVKEY");
  });

  it("logout removes a stored credential", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(ANTHRO_KEY, "anthropic-apiKey")
    });
    const out = capture();
    const code = await authCommand(["logout", "--anthropic"], { ...io(), stdout: out.stdout });
    expect(code).toBe(0);
    expect(out.text()).toContain("Removed anthropic credential");
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("logout of a vendor with nothing stored says so instead of reporting a removal (F-095)", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("sk-openai-LOGOUTtwice", "openai-apiKey")
    });
    const first = capture();
    expect(await authCommand(["logout", "--openai"], { ...io(), stdout: first.stdout })).toBe(0);
    expect(first.text()).toContain("Removed openai credential");
    // The second logout has nothing to remove and must not claim otherwise.
    const second = capture();
    expect(await authCommand(["logout", "--openai"], { ...io(), stdout: second.stdout })).toBe(0);
    expect(second.text()).toBe("No openai credential stored; nothing removed.\n");
    expect(second.text()).not.toContain("Removed");
  });

  it("login --oauth refuses without ToS acknowledgment in non-interactive mode (fail-closed)", async () => {
    const out = capture();
    const code = await authCommand(["login", "--openai", "--oauth"], { ...io(), stdout: out.stdout });
    expect(code).toBe(1);
    expect(out.text()).toMatch(/gray area|acknowledg/i);
    expect(out.text()).toMatch(/--api-key|interactively/i);
  });

  it("login --anthropic --oauth runs the Anthropic PKCE flow and stores OAuth tokens", async () => {
    const out = capture();
    const opened: string[] = [];
    const code = await authCommand(["login", "--anthropic", "--oauth", "--accept-subscription-terms"], {
      ...io(),
      stdout: out.stdout,
      isTty: true,
      fetch: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: "anthropic-oauth-access", refresh_token: "anthropic-oauth-refresh", expires_in: 3600 }),
        text: async () => ""
      })) as unknown as typeof fetch,
      openBrowser: (url) => { opened.push(url); },
      autoCallback: (url) => ({ code: "auth-code", state: new URL(url).searchParams.get("state") ?? "" })
    });
    expect(code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain("claude.ai/oauth/authorize");
    const cfg = await new OmegaConnectStore({ dir: home }).load();
    expect(cfg.credentials.anthropic?.authMode).toBe("oauth");
    expect(cfg.credentials.anthropic?.secret.reveal()).toBe("anthropic-oauth-access");
  });

  it("login --anthropic --reuse imports the Claude Code credential read-only", async () => {
    const out = capture();
    const code = await authCommand(["login", "--anthropic", "--reuse", "--accept-subscription-terms"], {
      ...io(),
      stdout: out.stdout,
      readClaudeCode: async () => ({
        ok: true,
        origin: "/tmp/.claude/.credentials.json",
        credential: {
          vendor: "anthropic",
          authMode: "oauth",
          secret: new RedactedSecret("claude-imported-access", "anthropic-oauth"),
          refreshToken: new RedactedSecret("claude-imported-refresh", "anthropic-refresh"),
          source: "reuse"
        }
      })
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("Imported anthropic oauth credential");
    expect(out.text()).toContain("read-only");
    const cfg = await new OmegaConnectStore({ dir: home }).load();
    expect(cfg.credentials.anthropic?.secret.reveal()).toBe("claude-imported-access");
  });

  it("login --claude-code works as a flag and --key claude-code does not hijack openai login", async () => {
    const out1 = capture();
    const code1 = await loginCommand(["--claude-code"], {
      ...io(),
      stdout: out1.stdout,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
      probeClaudeCodeAuth: async () => ({
        installed: true,
        binaryPath: "/usr/local/bin/claude",
        loggedIn: true,
        subscriptionType: "max"
      })
    });
    expect(code1).toBe(0);
    expect(out1.text()).toContain("omega chat --backend claude-code");

    const out2 = capture();
    const code2 = await loginCommand(["openai", "--api-key", "--key", "claude-code"], {
      ...io(),
      stdout: out2.stdout
    });
    expect(code2).toBe(0);
    const cfg = await new OmegaConnectStore({ dir: home }).load();
    expect(cfg.credentials.openai?.secret.reveal()).toBe("claude-code");
  });

  it("omega login --reuse without a vendor keeps the local Claude Code route", async () => {
    const out = capture();
    const code = await loginCommand(["--reuse"], {
      ...io(),
      stdout: out.stdout,
      isTty: true,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
      probeClaudeCodeAuth: async () => ({
        installed: true,
        binaryPath: "/usr/local/bin/claude",
        loggedIn: true,
        subscriptionType: "max"
      })
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("omega chat --backend claude-code");
  });

  it("login --openai --oauth (EXPERIMENTAL): runs the flow, captures the ChatGPT account id from the id_token", async () => {
    // The ChatGPT-subscription path: completes the OAuth (callback pinned) and parses the account id
    // from the id_token JWT for the backend `chatgpt-account-id` header.
    const idTokenPayload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_test_123" } })
    ).toString("base64url");
    const idToken = `eyJhbGciOiJub25lIn0.${idTokenPayload}.sig`;
    const tokenFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: "oai-oauth-access", id_token: idToken, expires_in: 3600 }),
        text: async () => ""
      }) as Response) as unknown as typeof fetch;
    const out = capture();
    // The browser seam: without it the flow would open the developer's real browser on auth.openai.com.
    const opened: string[] = [];
    const code = await authCommand(["login", "--openai", "--oauth"], {
      ...io(),
      stdout: out.stdout,
      prompt: async () => "yes", // acknowledge ToS
      isTty: true,
      fetch: tokenFetch,
      now: () => 1000,
      openBrowser: (url) => { opened.push(url); },
      autoCallback: (url) => ({ code: "c", state: new URL(url).searchParams.get("state") ?? "" })
    });
    expect(code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(new URL(opened[0]!).host).toBe("auth.openai.com");
    expect(new URL(opened[0]!).searchParams.get("state")).toMatch(/\S/);
    expect(out.text()).toMatch(/Sign in with ChatGPT/i);
    const cfg = await new OmegaConnectStore({ dir: home }).load();
    expect(cfg.credentials.openai?.authMode).toBe("oauth");
    expect(cfg.credentials.openai?.secret.reveal()).toBe("oai-oauth-access");
    // The account id was parsed from the id_token and stored for the backend header.
    expect(cfg.credentials.openai?.meta?.chatgptAccountId).toBe("acct_test_123");
  });
});

describe("loginViaOAuth (the programmatic entry point the TUI auth overlay calls) is ToS-gated", () => {
  // F-003: `omega auth login --oauth` refused without the ToS acknowledgment, but `loginViaOAuth` —
  // which the TUI then called with a bare `{ stdout }` io — skipped the gate and stored an OAuth credential.
  // Since F-L04-03 the only subscription login is OpenAI's (ChatGPT); Anthropic is refused outright.
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-loginviaoauth-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const tokenFetch = (async () =>
    ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: "oai-oauth-VIAOAUTHaccess", expires_in: 3600 }),
      text: async () => ""
    }) as Response) as unknown as typeof fetch;
  function oauthSeams(onBrowser: () => void): Partial<AuthCommandIo> {
    return {
      openBrowser: onBrowser,
      fetch: tokenFetch,
      now: () => 1000,
      autoCallback: (url) => ({ code: "c", state: new URL(url).searchParams.get("state") ?? "" })
    };
  }

  it("refuses without acknowledgment on a non-interactive io (a stdout sink only) and leaves the store unchanged", async () => {
    const store = new OmegaConnectStore({ dir: home });
    let browserOpened = false;
    const out = capture();
    // A programmatic caller's io: a stdout sink, no prompt, no isTty. (The chat TUI used to pass exactly
    // this; it now passes a prompt backed by its terms card and isTty: true, X03.)
    const code = await loginViaOAuth(store, "openai", {
      stdout: out.stdout,
      ...oauthSeams(() => {
        browserOpened = true;
      })
    });
    expect(code).toBe(1);
    expect(browserOpened).toBe(false);
    expect(out.text()).toMatch(/ChatGPT subscription terms/i);
    expect(out.text()).toMatch(/Refusing without acknowledgment/);
    const cfg = await new OmegaConnectStore({ dir: home }).load();
    expect(cfg.credentials.openai).toBeUndefined();
    expect(cfg.tosAcknowledged).toBe(false);
    expect(existsSync(path.join(home, "connect.json"))).toBe(false);
  });

  it("also refuses with an explicit isTty:false io", async () => {
    const store = new OmegaConnectStore({ dir: home });
    const code = await loginViaOAuth(store, "openai", {
      stdout: capture().stdout,
      isTty: false,
      ...oauthSeams(() => undefined)
    });
    expect(code).toBe(1);
    expect((await store.load()).credentials.openai).toBeUndefined();
  });

  it("with a stored acknowledgment, stores the OAuth credential", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.acknowledgeTos("2026-09-23T00:00:00Z");
    const code = await loginViaOAuth(store, "openai", {
      stdout: capture().stdout,
      ...oauthSeams(() => undefined)
    });
    expect(code).toBe(0);
    const cfg = await store.load();
    expect(cfg.credentials.openai?.authMode).toBe("oauth");
    expect(cfg.credentials.openai?.secret.reveal()).toBe("oai-oauth-VIAOAUTHaccess");
  });

  it("with an injected prompt, acknowledging at the prompt records it and stores the credential", async () => {
    const store = new OmegaConnectStore({ dir: home });
    const code = await loginViaOAuth(store, "openai", {
      stdout: capture().stdout,
      prompt: async () => "yes",
      ...oauthSeams(() => undefined)
    });
    expect(code).toBe(0);
    const cfg = await store.load();
    expect(cfg.tosAcknowledged).toBe(true);
    expect(cfg.credentials.openai?.authMode).toBe("oauth");
  });
});

describe("omega login (smooth entry point)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-login-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });
  function io(extra: Partial<AuthCommandIo> = {}): AuthCommandIo {
    return {
      stdout: capture().stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false,
      ...extra
    };
  }

  it("--help says --pair is approved from an install sharing this Omega home, not from any machine", async () => {
    const out = capture();
    expect(await loginCommand(["--help"], { ...io(), stdout: out.stdout })).toBe(0);
    const pairLine = out.text().split("\n").find((line) => line.includes("omega login --pair")) ?? "";
    expect(pairLine).toContain("approve from another Omega install that shares this $OMEGA_HOME");
  });

  it("explicit `login openai --api-key --key …` stores without prompting", async () => {
    const code = await loginCommand(["openai", "--api-key", "--key", "sk-openai-LOGINKEY"], io());
    expect(code).toBe(0);
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.openai?.secret.reveal()).toBe(
      "sk-openai-LOGINKEY"
    );
  });

  it("`login openai` (no method) defaults to the API-key path, never the doomed browser OAuth", async () => {
    let browserOpened = false;
    const out = capture();
    const code = await loginCommand(["openai"], {
      ...io(),
      stdout: out.stdout,
      isTty: true,
      prompt: async () => "sk-openai-DEFAULTKEY", // the API-key prompt
      openBrowser: () => { browserOpened = true; } // must NOT be called
    });
    expect(code).toBe(0);
    expect(browserOpened).toBe(false);
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.openai?.secret.reveal()).toBe(
      "sk-openai-DEFAULTKEY"
    );
  });

  it("`login codex` (no method) also defaults to the API-key path", async () => {
    let browserOpened = false;
    const code = await loginCommand(["codex"], {
      ...io(),
      isTty: true,
      prompt: async () => "sk-openai-CODEXKEY",
      openBrowser: () => { browserOpened = true; }
    });
    expect(code).toBe(0);
    expect(browserOpened).toBe(false);
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.openai?.secret.reveal()).toBe(
      "sk-openai-CODEXKEY"
    );
  });

  it("interactive picker choice 2 → the Anthropic Console, then the pasted key is stored as an API key", async () => {
    const answers = ["2", ANTHRO_KEY]; // pick the Anthropic API key, then paste it
    let i = 0;
    const opened: string[] = [];
    const out = capture();
    const code = await loginCommand([], {
      ...io(),
      stdout: out.stdout,
      isTty: true,
      prompt: async () => answers[i++] ?? "",
      openBrowser: (url) => { opened.push(url); }
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("Claude subscription");
    expect(opened).toEqual(["https://platform.claude.com/settings/keys"]);
    expect(out.text()).not.toContain(ANTHRO_KEY);
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.anthropic?.secret.reveal()).toBe(
      ANTHRO_KEY
    );
  });

  it("interactive picker choice 1 without Claude Code installed fails clearly and stores nothing", async () => {
    let browserOpened = false;
    const out = capture();
    const code = await loginCommand([], {
      ...io(),
      stdout: out.stdout,
      isTty: true,
      prompt: async () => "1",
      locateClaudeCode: () => ({ ok: false, reason: "Claude Code (`claude`) was not found (fixture)." }),
      openBrowser: () => { browserOpened = true; }
    });
    expect(code).toBe(1);
    expect(browserOpened).toBe(false);
    expect(out.text()).toContain("Claude Code (`claude`) was not found");
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.anthropic).toBeUndefined();
  });

  it("picker: the local Claude Code choice stays separate from the reusable credential import", async () => {
    let i = 0;
    const out = capture();
    const code = await loginCommand([], {
      ...io(),
      stdout: out.stdout,
      isTty: true,
      prompt: async () => ["1"][i++] ?? "",
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
      probeClaudeCodeAuth: async () => ({
        installed: true,
        binaryPath: "/usr/local/bin/claude",
        loggedIn: true,
        subscriptionType: "pro"
      })
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("omega chat --backend claude-code");
  });
});

describe("omega setup (frictionless detection)", () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-workspace-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  it("detects an env API key and reports a ready backend without prompting", async () => {
    const out = capture();
    const code = await setupCommand(["--verbose"], {
      stdout: out.stdout,
      env: { ANTHROPIC_API_KEY: "sk-ant-api03-ENVKEY12345", OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });
    expect(code).toBe(0);
    expect(out.text()).toMatch(/Credentials ready for: anthropic/);
    expect(out.text()).toContain(`Ready. Model: ${DEFAULT_MODELS.anthropic} (change with /model). Next: omega chat --backend anthropic\n`);
    // --verbose keeps the chat setup contract sheet the default output no longer prints.
    expect(out.text()).toContain("chat setup contract:");
    expect(out.text()).toContain("project setup not-complete");
    expect(out.text()).toContain("first run:");
    expect(out.text()).toContain("do first      omega chat --backend anthropic");
    expect(out.text()).toContain("guided path   omega chat --backend anthropic -> /setup wizard -> /setup verify --json -> /setup smoke --json");
    expect(out.text()).toContain("headless      omega setup --answers <json-or-file> --dry-run --check -> omega setup --answers <json-or-file> --apply --check --yes -> omega chat --backend anthropic");
    expect(out.text()).toContain("boundary      receipt-only; no commands are run; secrets are never printed");
    expect(out.text()).toContain("/now --json");
    expect(out.text()).toContain("/setup apply --answers .omega/setup.answers.json --yes --json");
    expect(out.text()).not.toContain("ENVKEY12345");
  });

  it("omega setup --json separates provider readiness from project chat setup", async () => {
    const out = capture();
    const code = await setupCommand(["--json"], {
      stdout: out.stdout,
      env: { OPENAI_API_KEY: "sk-openai-json-secret" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });

    expect(code).toBe(0);
    expect(out.text()).not.toContain("sk-openai-json-secret");
    const parsed = JSON.parse(out.text()) as {
      setupOnboarding: {
        protocol: string;
        status: string;
        credentials: {
          status: string;
          readyBackends: Array<{ backend: string; source: string; startCommand: string }>;
          valuesPrinted: boolean;
        };
        projectSetup: { status: string; source: string };
        setupContract: {
          cockpit: string;
          start: string;
          dryRun: string;
          apply: string;
          verify: string;
          smoke: string;
          sequence: string[];
        };
        next: string;
        safety: Record<string, boolean>;
      };
    };
    expect(parsed.setupOnboarding).toMatchObject({
      protocol: "omega-setup-chat-onboarding/v0",
      status: "project-setup-required",
      credentials: {
        status: "ready",
        readyBackends: [expect.objectContaining({ backend: "openai", source: "env", startCommand: "omega chat --backend openai" })],
        valuesPrinted: false
      },
      projectSetup: { status: "not-complete", source: ".omega/chat.config.json" },
      setupContract: {
        cockpit: "/now --json",
        start: "/setup next --json",
        dryRun: "/setup plan --answers .omega/setup.answers.json --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
        verify: "/setup verify --json",
        smoke: "/setup smoke --json",
        sequence: expect.arrayContaining(["/now --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "omega chat --backend openai"])
      },
      firstRun: {
        status: "project-setup-required",
        exactNext: "omega chat --backend openai",
        guidedPath: ["omega chat --backend openai", "/setup wizard", "/setup verify --json", "/setup smoke --json"],
        headlessPath: [
          "omega setup --answers <json-or-file> --dry-run --check",
          "omega setup --answers <json-or-file> --apply --check --yes",
          "omega chat --backend openai"
        ],
        insideChat: {
          cockpit: "/now --json",
          setup: "/setup wizard",
          verify: "/setup verify --json",
          smoke: "/setup smoke --json"
        },
        boundary: "receipt-only; no commands are run; secrets are never printed"
      },
      next: "/now --json",
      safety: expect.objectContaining({
        projectConfigWritesByDefault: false,
        projectConfigWriteRequiresWizardOrApply: true,
        printsSecrets: false,
        modelTurn: false
      })
    });
  });

  it("omega setup detects all shared-catalog API-key vendors from env", async () => {
    const out = capture();
    const secret = "gemini-env-secret";
    const code = await setupCommand(["--json"], {
      stdout: out.stdout,
      env: { GEMINI_API_KEY: secret } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });

    expect(code).toBe(0);
    expect(out.text()).not.toContain(secret);
    const parsed = JSON.parse(out.text()) as {
      setupOnboarding: {
        credentials: { readyBackends: Array<{ backend: string; source: string; startCommand: string }> };
        supportedVendors: Array<{ vendor: string; apiKeyEnv: string; defaultModel: string; aliases: string[] }>;
      };
    };
    expect(parsed.setupOnboarding.credentials.readyBackends).toEqual([
      expect.objectContaining({ backend: "google", source: "env", startCommand: "omega chat --backend google" })
    ]);
    expect(parsed.setupOnboarding.supportedVendors).toEqual(expect.arrayContaining([
      expect.objectContaining({ vendor: "google", apiKeyEnv: "GEMINI_API_KEY", defaultModel: "gemini-3.5-flash-lite", aliases: ["gemini"] }),
      expect.objectContaining({ vendor: "groq", apiKeyEnv: "GROQ_API_KEY" }),
      expect.objectContaining({ vendor: "openrouter", apiKeyEnv: "OPENROUTER_API_KEY" }),
      expect.objectContaining({ vendor: "xai", apiKeyEnv: "XAI_API_KEY", aliases: ["grok"] }),
      expect.objectContaining({ vendor: "deepseek", apiKeyEnv: "DEEPSEEK_API_KEY" }),
      expect.objectContaining({ vendor: "mistral", apiKeyEnv: "MISTRAL_API_KEY" })
    ]));
  });

  it("with no backend + scripted prompts, stores a pasted key", async () => {
    const answers = ["anthropic", ANTHRO_KEY];
    let i = 0;
    const out = capture();
    const code = await setupCommand(["--verbose"], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: true,
      prompt: async () => answers[i++] ?? ""
    });
    expect(code).toBe(0);
    expect(out.text()).not.toContain(ANTHRO_KEY);
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.anthropic?.secret.reveal()).toBe(
      ANTHRO_KEY
    );
    expect(out.text()).toContain("chat setup contract:");
    expect(out.text()).toContain("project setup not-complete");
    expect(out.text()).toContain("guided path   omega chat --backend anthropic -> /setup wizard -> /setup verify --json -> /setup smoke --json");
    expect(out.text()).toContain("/setup next --json");
  });

  it("with no backend + a shared-catalog alias, stores that vendor key", async () => {
    const geminiKey = "gemini-pasted-key";
    const answers = ["gemini", geminiKey];
    let i = 0;
    const out = capture();
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: true,
      prompt: async () => answers[i++] ?? ""
    });

    expect(code).toBe(0);
    expect(out.text()).not.toContain(geminiKey);
    expect((await new OmegaConnectStore({ dir: home }).load()).credentials.google?.secret.reveal()).toBe(
      geminiKey
    );
    expect(out.text()).toContain("Stored google API key.\n");
    // The store saved google as the default backend, so a bare `omega chat` uses it.
    expect(out.text()).toContain("Ready. Model: gemini-3.5-flash-lite (change with /model). Next: omega chat\n");
  });

  it("headless --answers --dry-run --check emits setup parity receipts without writing or leaking secrets", async () => {
    const answersFile = path.join(workspace, "setup.answers.json");
    writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ scripts: { test: "vitest", lint: "eslint ." } }), "utf8");
    writeFileSync(answersFile, JSON.stringify({
      backend: "anthropic",
      model: "claude-sonnet-4",
      projectInstructions: "Run tests before merge.",
      commands: { test: "pnpm test", lint: "pnpm lint" },
      mcpPolicy: "trusted-project-config",
      subagentPolicy: "manual-researcher-coder",
      smokePreference: "live-explicit",
      sandboxRoots: [workspace],
      verification: ["config-parse", "chat-config-load", "sandbox-policy-present"]
    }), "utf8");
    const out = capture();
    const secret = "sk-ant-api03-ENVKEY-dont-print-me";
    const code = await setupCommand(["--answers", answersFile, "--dry-run", "--check", "--smoke", "--json"], {
      stdout: out.stdout,
      env: { ANTHROPIC_API_KEY: secret } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });

    expect(code).toBe(0);
    expect(out.text()).not.toContain(secret);
    expect(existsSync(path.join(workspace, ".omega", "chat.config.json"))).toBe(false);
    const parsed = JSON.parse(out.text().trim()) as {
      setupBootstrap: {
        protocol: string;
        writes: boolean;
        plan: { protocol: string; writes: boolean; proposedConfig: { setup?: { projectInstructions?: string; smokePreference?: string } } };
        verify: { protocol: string; ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> };
        smoke: { protocol: string; ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> };
      };
    };
    expect(parsed.setupBootstrap.protocol).toBe("omega-setup-bootstrap/v0");
    expect(parsed.setupBootstrap.writes).toBe(false);
    expect(parsed.setupBootstrap.plan.protocol).toBe("omega-chat-setup-plan/v0");
    expect(parsed.setupBootstrap.plan.writes).toBe(false);
    expect(parsed.setupBootstrap.plan.proposedConfig.setup?.projectInstructions).toBe("Run tests before merge.");
    expect(parsed.setupBootstrap.plan.proposedConfig.setup?.smokePreference).toBe("live-explicit");
    expect(parsed.setupBootstrap.verify.protocol).toBe("omega-chat-setup-verify/v0");
    expect(parsed.setupBootstrap.verify.ok).toBe(true);
    expect(parsed.setupBootstrap.verify.checks.find((check) => check.name === "antiLeakSandbox")).toMatchObject({
      ok: true,
      detail: ".env read denied by sandbox anti-leak policy"
    });
    expect(parsed.setupBootstrap.verify.checks.find((check) => check.name === "credentials")?.detail).toBe(
      "ANTHROPIC_API_KEY present (value redacted)"
    );
    expect(parsed.setupBootstrap.smoke.protocol).toBe("omega-chat-setup-smoke/v0");
    expect(parsed.setupBootstrap.smoke.ok).toBe(true);
    expect(parsed.setupBootstrap.smoke.checks.find((check) => check.name === "credentials")?.detail).toBe(
      "ANTHROPIC_API_KEY present (value redacted)"
    );
  });

  it("headless --answers --apply --check --yes writes reviewed chat config and still redacts secrets", async () => {
    const answersFile = path.join(workspace, "setup.answers.json");
    writeFileSync(answersFile, JSON.stringify({
      backend: "anthropic",
      model: "claude-sonnet-4",
      projectInstructions: "Prefer pnpm and run focused tests.",
      commands: { test: "pnpm test", lint: "pnpm lint" },
      subagentPolicy: "manual-researcher-coder",
      smokePreference: "skip",
      sandboxRoots: [workspace]
    }), "utf8");
    const out = capture();
    const secret = "sk-ant-api03-APPLY-secret-value";
    const code = await setupCommand(["--answers", answersFile, "--apply", "--check", "--smoke", "--yes", "--json"], {
      stdout: out.stdout,
      env: { ANTHROPIC_API_KEY: secret } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });

    expect(code).toBe(0);
    expect(out.text()).not.toContain(secret);
    const configPath = path.join(workspace, ".omega", "chat.config.json");
    expect(existsSync(configPath)).toBe(true);
    const written = JSON.parse(readFileSync(configPath, "utf8")) as {
      backend: string;
      model: string;
      setup: { completedAt: string; projectInstructions: string; commands: { test: string }; smokePreference: string };
    };
    expect(written.backend).toBe("anthropic");
    expect(written.model).toBe("claude-sonnet-4");
    expect(written.setup.projectInstructions).toBe("Prefer pnpm and run focused tests.");
    expect(written.setup.commands.test).toBe("pnpm test");
    expect(written.setup.smokePreference).toBe("skip");
    expect(written.setup.completedAt).not.toBe("on-write");
    expect(out.text()).not.toContain("APPLY-secret-value");
    const parsed = JSON.parse(out.text().trim()) as {
      setupBootstrap: {
        ok: boolean;
        writes: boolean;
        applied: { protocol: string; ok: boolean; wrote: boolean; config: { setup?: { completedAt?: string } } };
        smoke: { protocol: string; ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> };
        verify: { checks: Array<{ name: string; ok: boolean; detail: string }> };
      };
    };
    expect(parsed.setupBootstrap.ok).toBe(true);
    expect(parsed.setupBootstrap.writes).toBe(true);
    expect(parsed.setupBootstrap.applied.protocol).toBe("omega-setup-apply/v0");
    expect(parsed.setupBootstrap.applied.wrote).toBe(true);
    expect(parsed.setupBootstrap.applied.config.setup?.completedAt).not.toBe("on-write");
    expect(parsed.setupBootstrap.verify.checks.find((check) => check.name === "configParse")).toMatchObject({
      ok: true,
      detail: "project config parses"
    });
    expect(parsed.setupBootstrap.verify.checks.find((check) => check.name === "credentials")?.detail).toBe(
      "ANTHROPIC_API_KEY present (value redacted)"
    );
    expect(parsed.setupBootstrap.smoke.protocol).toBe("omega-chat-setup-smoke/v0");
    expect(parsed.setupBootstrap.smoke.checks.find((check) => check.name === "credentials")?.detail).toBe(
      "ANTHROPIC_API_KEY present (value redacted)"
    );
  });

  it("headless --answers --apply --check honors stored credentials during verify", async () => {
    const answersFile = path.join(workspace, "setup.answers.json");
    writeFileSync(answersFile, JSON.stringify({
      backend: "anthropic",
      model: "claude-sonnet-4",
      smokePreference: "skip",
      sandboxRoots: [workspace]
    }), "utf8");
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret("sk-ant-api03-STORED-secret-value", "anthropic-apiKey"),
      source: "manual"
    });
    const out = capture();
    const code = await setupCommand(["--answers", answersFile, "--apply", "--check", "--yes", "--json"], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store,
      workspaceRoot: workspace,
      isTty: false
    });

    expect(code).toBe(0);
    expect(out.text()).not.toContain("STORED-secret-value");
    const parsed = JSON.parse(out.text().trim()) as {
      setupBootstrap: {
        ok: boolean;
        verify: { ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> };
      };
    };
    expect(parsed.setupBootstrap.ok).toBe(true);
    expect(parsed.setupBootstrap.verify.ok).toBe(true);
    expect(parsed.setupBootstrap.verify.checks.find((check) => check.name === "credentials")).toMatchObject({
      ok: true,
      detail: "anthropic stored credential present (value redacted)"
    });
  });

  it("headless --smoke --live adds an explicit model provider smoke check", async () => {
    const out = capture();
    const code = await setupCommand(["--answers", JSON.stringify({
      backend: "echo",
      model: "echo",
      commands: { test: "npm test" }
    }), "--dry-run", "--check", "--smoke", "--live", "--json"], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });

    expect(code).toBe(0);
    const parsed = JSON.parse(out.text().trim()) as {
      setupBootstrap: {
        smoke: {
          protocol: string;
          checks: Array<{ name: string; level: string; ok: boolean; detail: string }>;
        };
      };
    };
    expect(parsed.setupBootstrap.smoke.protocol).toBe("omega-chat-setup-smoke/v0");
    expect(parsed.setupBootstrap.smoke.checks.find((check) => check.name === "modelProvider")).toMatchObject({
      level: "required",
      ok: true
    });
    expect(parsed.setupBootstrap.smoke.checks.find((check) => check.name === "modelProvider")?.detail).toMatch(
      /echo generate\(\) returned \d+ char/
    );
  });

  it("headless --apply without --yes refuses to write in non-interactive mode", async () => {
    const answersFile = path.join(workspace, "setup.answers.json");
    writeFileSync(answersFile, JSON.stringify({ backend: "echo", projectInstructions: "Do not write without approval." }), "utf8");
    const out = capture();
    const code = await setupCommand(["--answers", answersFile, "--apply", "--json"], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });

    expect(code).toBe(1);
    expect(existsSync(path.join(workspace, ".omega", "chat.config.json"))).toBe(false);
    const parsed = JSON.parse(out.text().trim()) as {
      setupBootstrap: { writes: boolean; applied: { wrote: boolean; reason: string } };
    };
    expect(parsed.setupBootstrap.writes).toBe(false);
    expect(parsed.setupBootstrap.applied).toMatchObject({
      wrote: false,
      reason: "setup_apply_not_confirmed"
    });
  });
});

describe("resolveConnectBackend", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-backend-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("builds an Anthropic provider from a stored API key (default model)", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(ANTHRO_KEY, "anthropic-apiKey")
    });
    const r = await resolveConnectBackend({ vendor: "anthropic", store, env: {} as NodeJS.ProcessEnv });
    expect(r.ok).toBe(true);
    if (r.ok) {
      // The provider registers under the model name (the agent's routing key), not a vendor label.
      expect(r.provider.id).toBe("claude-opus-5-5");
      expect(r.model).toBe("claude-opus-5-5");
      expect(r.source).toBe("store");
    }
  });

  it("falls back to an env API key when nothing is stored (Mode C, no setup)", async () => {
    const r = await resolveConnectBackend({
      vendor: "openai",
      store: new OmegaConnectStore({ dir: home }),
      env: { OPENAI_API_KEY: "sk-openai-ENVKEY" } as NodeJS.ProcessEnv
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.provider.id).toBe(r.model); // registered under the model name
      expect(r.source).toBe("env");
    }
  });

  it("EXPERIMENTAL: an OpenAI OAuth (ChatGPT) credential resolves to the private backend provider", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("oai-oauth-token", "openai-oauth"),
      meta: { chatgptAccountId: "acct_1" }
    });
    const r = await resolveConnectBackend({ vendor: "openai", store, env: {} as NodeJS.ProcessEnv });
    // No longer refused — it routes to the ChatGPT backend (covered end-to-end in connect/backend.test.ts).
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.authMode).toBe("oauth");
    }
  });

  it("returns a clear fail-closed reason when no credential exists", async () => {
    const r = await resolveConnectBackend({
      vendor: "anthropic",
      store: new OmegaConnectStore({ dir: home }),
      env: {} as NodeJS.ProcessEnv
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain("omega setup");
      expect(r.reason).toContain("omega login anthropic --api-key");
      expect(r.reason).toContain("ANTHROPIC_API_KEY");
    }
  });

  it("never writes the store during a read-only resolve (no clobber)", async () => {
    const store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret(ANTHRO_KEY, "k")
    });
    const before = readFileSync(path.join(home, "connect.json"), "utf8");
    await resolveConnectBackend({ vendor: "anthropic", store, env: {} as NodeJS.ProcessEnv });
    expect(readFileSync(path.join(home, "connect.json"), "utf8")).toBe(before);
  });
});

describe("live API key verification on login and setup", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-auth-verify-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("omega login openrouter rejects a 401 key, stores nothing, and never prints Backend ready", async () => {
    const badKey = "bad-key-00000000";
    const out = capture();
    const err = capture();
    const urls: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ error: { message: "User not found." } }), { status: 401 });
    }) as typeof fetch;

    const code = await loginCommand(["openrouter", "--api-key", "--key", badKey], {
      stdout: out.stdout,
      stderr: err.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false,
      fetch: mockFetch
    });
    expect(code).toBe(1);
    expect(urls).toEqual(["https://openrouter.ai/api/v1/key"]);
    expect(err.text()).toContain("Rejected openrouter API key (HTTP 401");
    expect(out.text()).not.toContain("Backend ready");
    expect(`${out.text()}${err.text()}`).not.toContain(badKey);
    const loaded = await new OmegaConnectStore({ dir: home }).load();
    expect(loaded.credentials.openrouter).toBeUndefined();
  });

  it("omega login openrouter accepts a 200 key and prints verified + Backend ready", async () => {
    const goodKey = "sk-or-v1-good-key-7777";
    const out = capture();
    const mockFetch = (async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://openrouter.ai/api/v1/key");
      return new Response(JSON.stringify({ data: { label: "live" } }), { status: 200 });
    }) as typeof fetch;

    const code = await loginCommand(["openrouter", "--api-key", "--key", goodKey], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false,
      fetch: mockFetch
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("Backend ready: openrouter");
    expect(out.text()).toContain("API key verified with openrouter.");
    expect(out.text()).not.toContain(goodKey);
  });

  it("omega login azure says in one line that the key was not checked, and a local server's optional key gets no such line", async () => {
    for (const [vendor, env, line] of [
      ["azure", { AZURE_OPENAI_ENDPOINT: "https://res.example.test" }, "Backend ready: azure"],
      ["azure", {}, "Note: "],
      ["ollama", {}, "Backend ready: ollama"]
    ] as const) {
      const out = capture();
      const code = await loginCommand([vendor, "--api-key", "--key", "fake-unchecked-key"], {
        stdout: out.stdout,
        env: { OMEGA_HOME: home, ...env } as NodeJS.ProcessEnv,
        store: new OmegaConnectStore({ dir: home }),
        isTty: false,
        fetch: async () => { throw new Error("nothing to send"); }
      });
      expect(code).toBe(0);
      expect(out.text()).toContain(line);
      expect(out.text().split("\n").filter((text) => text.includes("not checked"))).toEqual(
        vendor === "azure" ? ["The azure API key was not checked: azure has no fixed address its API key can be checked at."] : []
      );
    }
  });

  it("omega login openrouter with OMEGA_OFFLINE=1 stores the key as unverified and does not claim Backend ready", async () => {
    const out = capture();
    const code = await loginCommand(["openrouter", "--api-key", "--key", "sk-or-v1-offline-9999"], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OMEGA_OFFLINE: "1" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("could not verify openrouter API key (offline");
    expect(out.text()).not.toContain("Backend ready");
  });

  it("omega login anthropic/openai with ANTHROPIC_BASE_URL/OPENAI_BASE_URL set never sends the key to the vendor host and stores it", async () => {
    for (const [vendor, envName] of [["anthropic", "ANTHROPIC_BASE_URL"], ["openai", "OPENAI_BASE_URL"]] as const) {
      const proxyKey = `proxy-key-${vendor}-12345678`;
      const out = capture();
      const err = capture();
      const urls: string[] = [];
      const mockFetch = (async (url: string | URL | Request) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 });
      }) as typeof fetch;
      const code = await loginCommand([vendor, "--api-key", "--key", proxyKey], {
        stdout: out.stdout,
        stderr: err.stdout,
        env: { OMEGA_HOME: home, [envName]: "http://127.0.0.1:8317" } as NodeJS.ProcessEnv,
        store: new OmegaConnectStore({ dir: home }),
        isTty: false,
        fetch: mockFetch
      });
      expect(code, `${vendor}: ${err.text()}`).toBe(0);
      expect(urls).toEqual([]);
      expect(err.text()).not.toContain("Rejected");
      expect(`${out.text()}${err.text()}`).not.toContain(proxyKey);
      const loaded = await new OmegaConnectStore({ dir: home }).load();
      expect(loaded.credentials[vendor]?.secret.reveal()).toBe(proxyKey);
    }
  });

  it("omega login openai stores a key the vendor answers 403 for (restricted key), saved unverified", async () => {
    const restrictedKey = "sk-proj-restricted-key-4031";
    const out = capture();
    const err = capture();
    const mockFetch = (async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://api.openai.com/v1/models");
      return new Response(JSON.stringify({ error: { message: "You have insufficient permissions for this operation." } }), { status: 403 });
    }) as typeof fetch;
    const code = await loginCommand(["openai", "--api-key", "--key", restrictedKey], {
      stdout: out.stdout,
      stderr: err.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false,
      fetch: mockFetch
    });
    expect(code).toBe(0);
    expect(err.text()).not.toContain("Rejected");
    expect(out.text()).toContain("could not verify openai API key");
    expect(out.text()).toContain("HTTP 403");
    expect(`${out.text()}${err.text()}`).not.toContain(restrictedKey);
    const loaded = await new OmegaConnectStore({ dir: home }).load();
    expect(loaded.credentials.openai?.secret.reveal()).toBe(restrictedKey);
  });

  it("omega setup with OPENAI_BASE_URL set stores the key without calling the vendor host", async () => {
    const proxyKey = "proxy-key-setup-87654321";
    const out = capture();
    const err = capture();
    const answers = ["openai", proxyKey];
    const urls: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response("{}", { status: 401 });
    }) as typeof fetch;
    const code = await setupCommand([], {
      stdout: out.stdout,
      stderr: err.stdout,
      env: { OMEGA_HOME: home, OPENAI_BASE_URL: "http://127.0.0.1:8317/v1" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: home,
      isTty: true,
      prompt: async () => answers.shift() ?? "",
      fetch: mockFetch
    });
    expect(code).toBe(0);
    expect(urls).toEqual([]);
    expect(out.text()).toContain("Stored openai API key");
    const loaded = await new OmegaConnectStore({ dir: home }).load();
    expect(loaded.credentials.openai?.secret.reveal()).toBe(proxyKey);
  });

  it("omega setup rejects a 401 API key without storing it", async () => {
    const badKey = "sk-or-v1-setup-bad-5555";
    const out = capture();
    const err = capture();
    const answers = ["openrouter", badKey];
    const mockFetch = (async () => new Response(JSON.stringify({ error: { message: "Invalid key" } }), { status: 401 })) as typeof fetch;

    const code = await setupCommand([], {
      stdout: out.stdout,
      stderr: err.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: home,
      isTty: true,
      prompt: async () => answers.shift() ?? "",
      fetch: mockFetch
    });
    expect(code).toBe(1);
    expect(err.text()).toContain("Rejected openrouter API key (HTTP 401");
    expect(out.text()).not.toContain("Stored openrouter API key");
    expect(`${out.text()}${err.text()}`).not.toContain(badKey);
    const loaded = await new OmegaConnectStore({ dir: home }).load();
    expect(loaded.credentials.openrouter).toBeUndefined();
  });
});

describe("GitHub Copilot editor login reuse", () => {
  it("imports a read-only Copilot editor credential through auth login", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-copilot-auth-"));
    try {
      const store = new OmegaConnectStore({ dir: home });
      const out = capture();
      const code = await authCommand(["login", "--github-copilot", "--reuse", "--accept-subscription-terms"], {
        stdout: out.stdout,
        stderr: capture().stdout,
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: false,
        readCopilot: async () => ({
          ok: true,
          origin: "/fixture/apps.json",
          credential: {
            vendor: "github-copilot",
            authMode: "oauth",
            secret: new RedactedSecret("gho-editor-fixture", "github-copilot-oauth"),
            source: "reuse"
          }
        })
      });
      expect(code).toBe(0);
      expect(out.text()).toContain("Imported github-copilot oauth credential");
      expect(out.text()).not.toContain("gho-editor-fixture");
      expect((await store.load()).credentials["github-copilot"]?.secret.reveal()).toBe("gho-editor-fixture");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
