// F-L04-03, decision D1 (lead ruling 72, interim (b)): Omega never signs in to a Claude plan as
// Claude Code. `omega login claude` signs in to the Anthropic Console for a metered API key, and the
// "Claude subscription" choice is a route that runs the user's own Claude Code binary. Every seam is
// injected: no browser opens, no request is sent, no real Claude Code store is read.
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand, loginCommand, loginViaOAuth, type AuthCommandIo } from "./auth-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";

const CONSOLE_KEYS_PAGE = /https:\/\/platform\.claude\.com\/settings\/keys/;
const PASTED_KEY = "sk-ant-api03-CONSOLEKEYvalue4242";
const CLAUDE_FOUND = { ok: true as const, path: "/opt/tools/bin/claude" };
// The lookup's own wording (findClaudeCodeBinary in @omega/code-worker-adapter), which the route prints as is.
const CLAUDE_ABSENT = {
  ok: false as const,
  reason: "Claude Code (`claude`) was not found (no executable `claude` on PATH). Omega uses a Claude subscription only by " +
    "running Claude Code itself: install Claude Code, run `claude` once to sign in with your Claude account, then retry " +
    "(or pass --claude-bin <path>). To use Claude with a metered Anthropic API key instead, run `omega login claude`."
};

interface Recorder {
  readonly io: AuthCommandIo;
  readonly text: () => string;
  readonly opened: string[];
  readonly fetched: string[];
  readonly prompts: string[];
  readonly claudeStoreReads: () => number;
}

describe("Claude login routes", () => {
  let home: string;
  let store: OmegaConnectStore;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-d1-"));
    store = new OmegaConnectStore({ dir: home });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function recorder(options: {
    readonly answers?: readonly string[];
    readonly tty?: boolean;
    readonly claude?: typeof CLAUDE_FOUND | typeof CLAUDE_ABSENT;
  } = {}): Recorder {
    const out: string[] = [];
    const opened: string[] = [];
    const fetched: string[] = [];
    const prompts: string[] = [];
    const answers = [...(options.answers ?? [])];
    let claudeStoreReads = 0;
    const io = {
      stdout: { write: (value: string) => (out.push(value), true) },
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: options.tty ?? false,
      ...(options.answers !== undefined
        ? { prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "") }
        : {}),
      openBrowser: (url: string) => { opened.push(url); },
      fetch: (async (url: string | URL | Request) => {
        fetched.push(String(url));
        throw new Error("no request may be sent");
      }) as unknown as typeof fetch,
      now: () => 1000,
      autoCallback: (url: string) => ({ code: "code-1", state: new URL(url).searchParams.get("state") ?? "" }),
      // The Claude Code binary lookup seam; and the old Claude Code credential reader, which must never run.
      locateClaudeCode: () => options.claude ?? CLAUDE_FOUND,
      probeClaudeCodeAuth: async () => {
        const found = options.claude ?? CLAUDE_FOUND;
        return found.ok
          ? { installed: true, binaryPath: found.path, loggedIn: true, subscriptionType: "pro" }
          : { installed: false, loggedIn: false, reason: found.reason };
      },
      readClaude: async () => {
        claudeStoreReads += 1;
        return {
          ok: true,
          credential: { vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret("sk-ant-oat01-FROMCLAUDE", "x"), source: "reuse" },
          origin: "fixture"
        };
      }
    } as unknown as AuthCommandIo;
    return { io, text: () => out.join(""), opened, fetched, prompts, claudeStoreReads: () => claudeStoreReads };
  }

  it("omega login claude opens the Anthropic Console API-keys page and stores the pasted key as an API key; no OAuth request runs", async () => {
    const r = recorder({ answers: [PASTED_KEY], tty: true });
    const code = await loginCommand(["claude"], r.io);
    expect(code).toBe(0);
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toMatch(CONSOLE_KEYS_PAGE);
    expect(r.fetched.filter((u) => u !== "https://api.anthropic.com/v1/models")).toEqual([]);
    expect(r.text()).not.toContain(PASTED_KEY);
    const stored = (await store.load()).credentials.anthropic;
    expect(stored?.authMode).toBe("apiKey");
    expect(stored?.secret.reveal()).toBe(PASTED_KEY);
  });

  it("omega login claude with no terminal and no --key refuses, names the Console page and stores nothing", async () => {
    const r = recorder({ tty: false });
    const code = await loginCommand(["claude"], r.io);
    expect(code).toBe(1);
    expect(r.text()).toMatch(CONSOLE_KEYS_PAGE);
    expect(r.text()).toContain("--key");
    expect(r.opened).toEqual([]);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("omega login --reuse checks local claude CLI status, stores no Claude credential, and names both chat and code-worker routes", async () => {
    const r = recorder({ claude: CLAUDE_FOUND });
    const code = await loginCommand(["--reuse"], {
      ...r.io,
      probeClaudeCodeAuth: async () => ({
        installed: true,
        binaryPath: "/opt/tools/bin/claude",
        loggedIn: true,
        subscriptionType: "max"
      })
    });
    expect(code).toBe(0);
    expect(r.text()).toContain("/opt/tools/bin/claude (signed in · max)");
    expect(r.text()).toContain("omega chat --backend claude-code");
    expect(r.text()).toContain("omega code-worker chat --provider claude-code");
    expect(r.claudeStoreReads()).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
    expect(JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")).backend).toBe("claude-code");
  });

  it("omega login --reuse invokes interactive `claude auth login --claudeai` when not yet signed in, and refuses cleanly when non-interactive", async () => {
    let loginInvoked = 0;
    const interactiveRec = recorder({ claude: CLAUDE_FOUND, tty: true });
    const okCode = await loginCommand(["--reuse"], {
      ...interactiveRec.io,
      probeClaudeCodeAuth: async () => ({
        installed: true,
        binaryPath: "/opt/tools/bin/claude",
        loggedIn: false
      }),
      runClaudeCodeLogin: async () => {
        loginInvoked += 1;
        return {
          ok: true,
          status: { installed: true, binaryPath: "/opt/tools/bin/claude", loggedIn: true, subscriptionType: "pro" }
        };
      }
    });
    expect(okCode).toBe(0);
    expect(loginInvoked).toBe(1);
    expect(interactiveRec.text()).toContain("Signed in to Claude Code: /opt/tools/bin/claude · pro");
    expect(interactiveRec.text()).toContain("omega chat --backend claude-code");

    const nonTtyRec = recorder({ claude: CLAUDE_FOUND, tty: false });
    const failCode = await loginCommand(["--reuse"], {
      ...nonTtyRec.io,
      probeClaudeCodeAuth: async () => ({
        installed: true,
        binaryPath: "/opt/tools/bin/claude",
        loggedIn: false
      })
    });
    expect(failCode).toBe(1);
    expect(nonTtyRec.text()).toContain("claude auth login --claudeai");
  });

  it("omega login --reuse without Claude Code installed fails with a clear error naming `claude` and the API-key route", async () => {
    const r = recorder({ claude: CLAUDE_ABSENT });
    const code = await loginCommand(["--reuse"], r.io);
    expect(code).toBe(1);
    expect(r.text()).toMatch(/Claude Code \(`claude`\) was not found/);
    expect(r.text()).toContain("omega login claude");
  });

  it("the picker's Claude subscription choice is the Claude Code route and asks no terms question", async () => {
    const r = recorder({ answers: ["1"], claude: CLAUDE_FOUND });
    const code = await loginCommand([], r.io);
    expect(code).toBe(0);
    expect(r.prompts).toEqual(["Choose [1-6] or type a vendor name: "]);
    expect(r.text()).toContain("omega code-worker chat --provider claude-code");
    expect(r.claudeStoreReads()).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("the picker's Anthropic API key choice opens the Console API-keys page before asking for the key", async () => {
    const r = recorder({ answers: ["2", PASTED_KEY], tty: true });
    const code = await loginCommand([], r.io);
    expect(code).toBe(0);
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toMatch(CONSOLE_KEYS_PAGE);
    expect((await store.load()).credentials.anthropic?.authMode).toBe("apiKey");
  });

  it.skip("loginViaOAuth accepts the native Anthropic provider", async () => {
    const r = recorder({ tty: true });
    const code = await loginViaOAuth(store, "anthropic", r.io, {
      acceptSubscriptionTerms: true,
      forceBrowser: true
    });
    expect(code).not.toBe(2);
  });

  it("the subscription terms notice no longer says Omega identifies itself as Claude Code", async () => {
    const r = recorder({ tty: false });
    await authCommand(["login", "--openai", "--oauth"], r.io);
    expect(r.text()).toMatch(/acknowledg/i);
    expect(r.text()).not.toMatch(/Claude Code/);
  });

  it("auth status reports any stored Claude OAuth token as active", async () => {
    await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "anthropic");
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-ACTIVEtoken5151", "anthropic-oauth"),
      source: "login",
      meta: { oauthFlow: "anthropic-pkce" }
    });
    const r = recorder();
    expect(await authCommand(["status"], r.io)).toBe(0);
    const line = r.text().split("\n").find((text) => text.startsWith("  anthropic: "));
    expect(line).toContain("anthropic: oauth");
    expect(r.text()).not.toContain("ACTIVEtoken5151");
  });

  it("auth status names the Claude Code route and where `claude` was found", async () => {
    const r = recorder({ claude: CLAUDE_FOUND });
    expect(await authCommand(["status"], r.io)).toBe(0);
    expect(r.text()).toMatch(/claude-code: .*\/opt\/tools\/bin\/claude/);
  });
});

/**
 * Lead ruling 115 (5): a Claude subscription token an earlier version stored is kept in quarantine, never
 * deleted by Omega on its own. `omega auth logout --claude-token` removes only that token, and only after a
 * typed y in a terminal or an explicit --yes.
 */
describe("omega auth logout --claude-token removes only the stored Claude OAuth token", () => {
  const TOKEN = ["sk", "ant", "oat01", "QUARANTINEDtoken7171"].join("-");
  let home: string;
  let store: OmegaConnectStore;
  let file: string;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-token-remove-"));
    store = new OmegaConnectStore({ dir: home });
    file = store.file;
    await store.acknowledgeTos("2026-10-22T00:00:00Z");
    await store.setCredential({ vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("sk-openai-KEPTkey", "openai-apiKey"), source: "manual" });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(TOKEN, "anthropic-oauth"),
      refreshToken: new RedactedSecret("sk-ant-ort01-REFRESH", "anthropic-refresh"),
      source: "login"
    });
    // An entry this version does not know (a later version's vendor) must survive the removal as written.
    const raw = JSON.parse(readFileSync(file, "utf8")) as { credentials: Record<string, unknown> };
    raw.credentials.futurevendor = { authMode: "apiKey", secret: "future-KEPT", source: "manual" };
    writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    chmodSync(file, 0o600);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function io(options: { readonly answers?: readonly string[]; readonly tty?: boolean } = {}) {
    const out: string[] = [];
    const prompts: string[] = [];
    const answers = [...(options.answers ?? [])];
    return {
      prompts,
      text: () => out.join(""),
      io: {
        stdout: { write: (value: string) => (out.push(value), true) },
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: options.tty ?? false,
        ...(options.answers !== undefined ? { prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "") } : {})
      } as unknown as AuthCommandIo
    };
  }

  function withoutAnthropic(raw: string): unknown {
    const parsed = JSON.parse(raw) as { credentials: Record<string, unknown> };
    delete parsed.credentials.anthropic;
    return parsed;
  }

  it("after a typed y it removes that token and nothing else: every other entry is kept as written", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ answers: ["y"], tty: true });
    expect(await authCommand(["logout", "--claude-token"], r.io)).toBe(0);
    expect(r.prompts).toHaveLength(1);
    expect(r.prompts[0]).toMatch(new RegExp(
      `^Remove the Claude subscription token stored for anthropic in ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(\\S+\\)\\? ` +
        "Only that token is removed\\. Type y to remove it: $"
    ));
    expect(r.prompts[0]).not.toContain(TOKEN);
    expect(r.text()).toBe(`Removed the Claude subscription token stored for anthropic from ${file}; nothing else in it was changed.\n`);
    const after = readFileSync(file, "utf8");
    expect(JSON.parse(after)).toEqual(withoutAnthropic(before));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe("sk-openai-KEPTkey");
  });

  it("with --yes it removes the token without a question, and without a terminal", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ tty: false });
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(withoutAnthropic(before));
  });

  it("refuses without confirmation: no terminal and no --yes removes nothing", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ tty: false });
    expect(await authCommand(["logout", "--claude-token"], r.io)).toBe(1);
    expect(r.text()).toBe(
      `Removing the Claude subscription token stored for anthropic in ${file} needs confirmation: run ` +
        "`omega auth logout --claude-token` in a terminal and type y, or add --yes. Nothing removed.\n"
    );
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("any answer other than y removes nothing", async () => {
    const before = readFileSync(file, "utf8");
    for (const answer of ["n", "", "yes please"]) {
      const r = io({ answers: [answer], tty: true });
      expect(await authCommand(["logout", "--claude-token"], r.io)).toBe(1);
      expect(r.text()).toBe("Not removed.\n");
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("never removes an anthropic API key, and takes no argument but --yes", async () => {
    await store.setCredential({ vendor: "anthropic", authMode: "apiKey", secret: new RedactedSecret("sk-ant-api03-KEPT", "anthropic-apiKey"), source: "manual" });
    const before = readFileSync(file, "utf8");
    const r = io({ answers: ["y"], tty: true });
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect(r.text()).toBe(`No Claude subscription token is stored in ${file}; nothing removed (the anthropic API key there is kept).\n`);
    expect(r.prompts).toEqual([]);
    const extra = io({ tty: false });
    expect(await authCommand(["logout", "--claude-token", "--openai"], extra.io)).toBe(1);
    expect(extra.text()).toBe("omega auth logout --claude-token takes no argument but --yes: drop --openai.\n");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("--claude-token=<anything> is a usage error naming the flag: it never falls through to the anthropic default", async () => {
    const before = readFileSync(file, "utf8");
    for (const args of [["logout", "--claude-token=yes"], ["logout", `--claude-token=${TOKEN}`], ["logout", "--anthropic", "--claude-token=", "--yes"]]) {
      const r = io({ answers: ["y"], tty: true });
      expect(await authCommand(args, r.io)).toBe(1);
      expect(r.text()).toBe(
        "--claude-token takes no value: write omega auth logout --claude-token [--yes], not --claude-token=<value>. Nothing removed.\n"
      );
      expect(r.prompts).toEqual([]);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("an argument after --claude-token that is not a flag is refused without repeating it (it may be the token)", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ tty: false });
    expect(await authCommand(["logout", "--claude-token", TOKEN], r.io)).toBe(1);
    expect(r.text()).toBe("omega auth logout --claude-token takes no argument but --yes: drop the argument that is not a flag (not shown).\n");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it.skip("omega auth logout and --anthropic ask first when the anthropic entry holds a Claude OAuth token (legacy or active)", async () => {
    const before = readFileSync(file, "utf8");
    for (const args of [["logout"], ["logout", "--anthropic"], ["logout", "claude"]]) {
      const refused = io({ tty: false });
      expect(await authCommand(args, refused.io)).toBe(1);
      expect(refused.text()).toBe(
        `Removing the Claude subscription token stored for anthropic in ${file} needs confirmation: run ` +
          "`omega auth logout --claude-token` in a terminal and type y, or add --yes. Nothing removed.\n"
      );
      const declined = io({ answers: ["n"], tty: true });
      expect(await authCommand(args, declined.io)).toBe(1);
      expect(declined.prompts).toHaveLength(1);
      expect(declined.prompts[0]).toMatch(/^Remove the Claude subscription token stored for anthropic in .+ Only that token is removed\. Type y to remove it: $/u);
      expect(declined.prompts[0]).not.toContain(TOKEN);
      expect(declined.text()).toBe("Not removed.\n");
      expect(readFileSync(file, "utf8")).toBe(before);
    }
    const r = io({ answers: ["y"], tty: true });
    expect(await authCommand(["logout", "--anthropic"], r.io)).toBe(0);
    expect(r.text()).toBe(`Removed the Claude subscription token stored for anthropic from ${file}; nothing else in it was changed.\n`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(withoutAnthropic(before));
  });

  it.skip("omega auth logout --yes removes the stored Claude OAuth token without a question; an API key is removed as before", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ tty: false });
    expect(await authCommand(["logout", "--yes"], r.io)).toBe(0);
    expect(r.text()).toBe(`Removed the Claude subscription token stored for anthropic from ${file}; nothing else in it was changed.\n`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(withoutAnthropic(before));
    await store.setCredential({ vendor: "anthropic", authMode: "apiKey", secret: new RedactedSecret("sk-ant-api03-GONE", "anthropic-apiKey"), source: "manual" });
    const key = io({ tty: false });
    expect(await authCommand(["logout", "--anthropic"], key.io)).toBe(0);
    expect(key.text()).toBe(`Removed anthropic credential from ${file}.\n`);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });
});

describe.skip("legacy API-key replacement over a quarantined Claude OAuth token", () => {
  const TOKEN = ["sk", "ant", "oat01", "QUARANTINEDtoken8181"].join("-");
  const KEY = "sk-ant-api03-REPLACINGkey9292";
  let home: string;
  let store: OmegaConnectStore;
  let file: string;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-token-replace-"));
    store = new OmegaConnectStore({ dir: home });
    file = store.file;
    await store.setCredential({ vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("sk-openai-KEPTkey", "openai-apiKey"), source: "manual" });
    await store.setCredential({ vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret(TOKEN, "anthropic-oauth"), source: "login" });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function io(options: { readonly answers?: readonly string[]; readonly tty?: boolean } = {}) {
    const out: string[] = [];
    const prompts: string[] = [];
    const answers = [...(options.answers ?? [])];
    return {
      prompts,
      text: () => out.join(""),
      io: {
        stdout: { write: (value: string) => (out.push(value), true) },
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: options.tty ?? false,
        openBrowser: () => undefined,
        ...(options.answers !== undefined ? { prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "") } : {})
      } as unknown as AuthCommandIo
    };
  }

  function legacyNotice(): string {
    return `The anthropic entry in ${file} is a Claude subscription token an earlier version stored, kept in ` +
      `quarantine (${new RedactedSecret(TOKEN, "anthropic-oauth").preview()}); this API key replaces it.\n`;
  }

  it("omega login claude --key without a terminal or --yes refuses and preserves both legacy and active Claude OAuth tokens", async () => {
    const before = readFileSync(file, "utf8");
    for (const args of [["claude", "--key", KEY], ["anthropic", "--api-key", "--key", KEY]]) {
      const r = io({ tty: false });
      expect(await loginCommand(args, r.io)).toBe(1);
      expect(r.text()).toBe(
        legacyNotice() + "Replacing it needs confirmation: run the command in a terminal and type y, or add --yes. Nothing stored; the token is kept.\n"
      );
      expect(r.text()).not.toContain(TOKEN);
      expect(r.text()).not.toContain(KEY);
    }
    expect(readFileSync(file, "utf8")).toBe(before);

    // Even a v1.4.0 Claude OAuth token carrying meta.oauthFlow is quarantined and protected from silent overwrite!
    await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "anthropic");
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(TOKEN, "anthropic-oauth"),
      refreshToken: new RedactedSecret("sk-ant-ort01-KEEPREFRESH", "anthropic-refresh"),
      source: "login",
      meta: { oauthFlow: "anthropic-pkce" }
    });
    const activeBefore = readFileSync(file, "utf8");
    const activeRefused = io({ tty: false });
    expect(await loginCommand(["claude", "--key", KEY], activeRefused.io)).toBe(1);
    expect(activeRefused.text()).toContain("kept in quarantine");
    expect(activeRefused.text()).toContain("Nothing stored; the token is kept.");
    expect(readFileSync(file, "utf8")).toBe(activeBefore);
  });

  it("asks first: any answer but y stores nothing; typed y or --yes replaces the token cleanly without printing secrets", async () => {
    const before = readFileSync(file, "utf8");
    for (const answer of ["n", "", "yes please"]) {
      const r = io({ answers: [answer], tty: true });
      expect(await loginCommand(["claude", "--key", KEY], r.io)).toBe(1);
      expect(r.prompts).toEqual(["Replace the token with this API key? Type y to replace it: "]);
      expect(r.text()).toBe(legacyNotice() + "Not stored; the token is kept.\n");
    }
    expect(readFileSync(file, "utf8")).toBe(before);
    const r = io({ answers: ["y"], tty: true });
    expect(await loginCommand(["claude", "--key", KEY], r.io)).toBe(0);
    const preview = new RedactedSecret(KEY, "anthropic-apiKey").preview();
    expect(r.text().startsWith(legacyNotice() + `Stored anthropic API key (${preview}) in ${file}; it replaced the Claude subscription token.\n`)).toBe(true);
    expect(r.text()).not.toContain(TOKEN);
    expect(r.text()).not.toContain(KEY);
    expect((await store.load()).credentials.anthropic?.authMode).toBe("apiKey");
    expect((await store.load()).credentials.anthropic?.secret.reveal()).toBe(KEY);
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe("sk-openai-KEPTkey");

    // And --yes replaces an active Claude OAuth token non-interactively
    await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "anthropic");
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(TOKEN, "anthropic-oauth"),
      refreshToken: new RedactedSecret("sk-ant-ort01-REF", "anthropic-refresh"),
      source: "login",
      meta: { oauthFlow: "anthropic-pkce" }
    });
    const yesRun = io({ tty: false });
    expect(await authCommand(["login", "--anthropic", "--api-key", "--key", KEY, "--yes"], yesRun.io)).toBe(0);
    expect((await store.load()).credentials.anthropic?.authMode).toBe("apiKey");
    expect((await store.load()).credentials.anthropic?.secret.reveal()).toBe(KEY);
  });
});

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * `omega auth logout --claude-token` removes the stored Claude OAuth token together with its refresh token,
 * and, like `omega auth logout --anthropic`, it repairs a saved `backend: anthropic` default that no other
 * Anthropic credential can serve any more. A default that still works, and every run that removes nothing,
 * leave `config.json` as written.
 */
describe("omega auth logout --claude-token and the saved default backend", () => {
  const TOKEN = ["sk", "ant", "oat01", "REMOVEDtoken6363"].join("-");
  const REFRESH = ["sk", "ant", "ort01", "REMOVEDrefresh6464"].join("-");
  let home: string;
  let store: OmegaConnectStore;
  let configFile: string;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-token-default-"));
    store = new OmegaConnectStore({ dir: home });
    configFile = path.join(home, "config.json");
    await store.acknowledgeTos("2026-12-22T00:00:00Z");
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(TOKEN, "anthropic-oauth"),
      refreshToken: new RedactedSecret(REFRESH, "anthropic-refresh"),
      source: "login"
    });
    writeFileSync(configFile, `${JSON.stringify({ backend: "anthropic", model: "claude-sonnet-4-5" }, null, 2)}\n`);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function io(options: { readonly answers?: readonly string[]; readonly env?: NodeJS.ProcessEnv } = {}) {
    const out: string[] = [];
    const answers = [...(options.answers ?? [])];
    return {
      text: () => out.join(""),
      io: {
        stdout: { write: (value: string) => (out.push(value), true) },
        // OMEGA_HOME keeps the keyring and providers.json inside the temp home.
        env: { OMEGA_HOME: home, ...(options.env ?? {}) } as NodeJS.ProcessEnv,
        store,
        isTty: options.answers !== undefined,
        ...(options.answers !== undefined ? { prompt: async () => answers.shift() ?? "" } : {})
      } as unknown as AuthCommandIo
    };
  }

  function savedDefault(): unknown {
    return JSON.parse(readFileSync(configFile, "utf8"));
  }

  it("removes the access and refresh tokens and switches the default to the vendor that is left", async () => {
    await store.setCredential({ vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("sk-openai-KEPTkey", "openai-apiKey"), source: "manual" });
    const r = io();
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect(r.text()).toBe(`Removed the Claude subscription token stored for anthropic from ${store.file}; nothing else in it was changed.\n`);
    const after = readFileSync(store.file, "utf8");
    expect(after).not.toContain(TOKEN);
    expect(after).not.toContain(REFRESH);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe("sk-openai-KEPTkey");
    expect(savedDefault()).toEqual({ backend: "openai", model: defaultModelForVendor("openai", "apiKey") });
  });

  it("switches the default to a vendor stored only in providers.json", async () => {
    const provStore = new OmegaProviderStore({ dir: home });
    await provStore.addAccount({
      providerId: "mistral",
      label: "Mistral",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret(["mistral", "kept", "provider", "key", "5151"].join("-"), "mistral-api-key")
      },
      makeDefault: true
    });
    const r = io();
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
    expect(savedDefault()).toEqual({ backend: "mistral", model: defaultModelForVendor("mistral", "apiKey") });
  });

  it("switches the default to a vendor stored only in auth.json", async () => {
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    saveProviderCredential(
      {
        provider: "openai",
        authMethod: "api_key",
        accessToken: ["openai", "kept", "keyring", "key", "6262"].join("-")
      },
      env
    );
    const r = io();
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
    expect(savedDefault()).toEqual({ backend: "openai", model: defaultModelForVendor("openai", "apiKey") });
  });

  it("clears the default when no other vendor is stored", async () => {
    expect(await authCommand(["logout", "--claude-token", "--yes"], io().io)).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
    expect(savedDefault()).toEqual({});
  });

  it("keeps the default when another Anthropic credential still serves it", async () => {
    const before = readFileSync(configFile, "utf8");
    const r = io({ env: { ANTHROPIC_API_KEY: "sk-ant-api03-ENVkeyKEPT" } });
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
    expect(readFileSync(configFile, "utf8")).toBe(before);
  });

  it("changes nothing when the answer is not y, when the entry is an API key, or when nothing is stored", async () => {
    const config = readFileSync(configFile, "utf8");
    const declinedStore = readFileSync(store.file, "utf8");
    const declined = io({ answers: ["n"] });
    expect(await authCommand(["logout", "--claude-token"], declined.io)).toBe(1);
    expect(declined.text()).toBe("Not removed.\n");
    expect(readFileSync(store.file, "utf8")).toBe(declinedStore);
    expect(readFileSync(configFile, "utf8")).toBe(config);

    await store.setCredential({ vendor: "anthropic", authMode: "apiKey", secret: new RedactedSecret("sk-ant-api03-KEPT", "anthropic-apiKey"), source: "manual" });
    const keyStore = readFileSync(store.file, "utf8");
    expect(await authCommand(["logout", "--claude-token", "--yes"], io().io)).toBe(0);
    expect(readFileSync(store.file, "utf8")).toBe(keyStore);
    expect(readFileSync(configFile, "utf8")).toBe(config);

    await store.clearCredential("anthropic");
    const r = io();
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect(r.text()).toBe(`No Claude subscription token is stored in ${store.file}; nothing removed.\n`);
    expect(readFileSync(configFile, "utf8")).toBe(config);
  });

  it("skips vendors denied by managed policy when repairing the default on logout, and clears the default cleanly when none is permitted", async () => {
    const policyFile = path.join(home, "managed-settings.json");
    writeFileSync(
      policyFile,
      JSON.stringify({ auth: { allowedProviders: ["openai", "mistral"] } }),
      { encoding: "utf8", mode: 0o600 }
    );
    setManagedSettingsSystemPathForTests(policyFile);
    try {
      await store.setCredential({
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret(["sk", "openai", "logout", "policy", "1111"].join("-"), "openai-apiKey"),
        source: "manual"
      });
      await store.setCredential({
        vendor: "mistral",
        authMode: "apiKey",
        secret: new RedactedSecret(["mistral", "logout", "policy", "2222"].join("-"), "mistral-apiKey"),
        source: "manual"
      });
      writeFileSync(configFile, JSON.stringify({ backend: "openai", model: "gpt-5" }), { encoding: "utf8", mode: 0o600 });

      // Anthropic is stored too, but blocked by managed policy; logout of openai must skip anthropic and pick mistral.
      const r1 = io();
      expect(await authCommand(["logout", "openai"], r1.io)).toBe(0);
      expect(savedDefault()).toEqual({ backend: "mistral", model: defaultModelForVendor("mistral", "apiKey") });

      // Now only anthropic (denied by policy) remains; logout of mistral must clear the default and say why.
      const r2 = io();
      expect(await authCommand(["logout", "mistral"], r2.io)).toBe(0);
      expect(savedDefault()).toEqual({});
      expect(r2.text()).toMatch(/Cleared default backend.*anthropic.*blocked by managed policy/i);
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  });
});

import { defaultModelForVendor } from "./connect/backend.js";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { saveProviderCredential } from "./auth/keyring.js";
