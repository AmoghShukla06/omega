import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink-testing-library";
import { authCommand, loginCommand } from "./auth-command.js";
import { setupCommand } from "./setup-command.js";
import { gatewayWhoamiCommand } from "./gateway-cli-commands.js";
import { OmegaConnectStore } from "./connect/store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { resolveConnectBackend } from "./connect/backend.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { ChatApp } from "./chat/tui/App.js";
import { applyTuiEvent, initialTuiState, MAX_SETTLED_TOOL_CARD_CHARS } from "./chat/tui/state.js";
import { MessageLine } from "./chat/tui/components/MessageLine.js";
import { defaultTuiTheme } from "./chat/tui/theme.js";
import { dispatchBackendSlashCommand, offlineSlashRefusal } from "./chat/tui/backend-bridge.js";
import { resolveChatStartupRuntime } from "./chat/startup-runtime.js";
import { createLiveTuiController } from "./chat/tui/live-controller.js";
import { classifyInstall, runUpdateCommand, updateInstructionFor } from "./update/update-command.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./chat/tui/types.js";

// Count every offline-bridge dispatch the controller makes, while keeping the real implementation.
vi.mock("./chat/tui/backend-bridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/tui/backend-bridge.js")>();
  return { ...actual, dispatchBackendSlashCommand: vi.fn(actual.dispatchBackendSlashCommand) };
});

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIo(env: NodeJS.ProcessEnv, extras: Record<string, unknown> = {}) {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s: string) => { out += s; return true; } },
    stderr: { write: (s: string) => { err += s; return true; } },
    env,
    isTty: false,
    ...extras,
    get out() { return out; },
    get err() { return err; }
  };
}

function waitTick(ms = 60): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function failedStartHandlers(messages: TuiMessage[], onDelta: (text: string) => void = () => {}): TuiEventHandlers {
  return {
    onMessage: (m) => { messages.push(m); },
    onStatus: () => {},
    onStreamDelta: onDelta,
    onStreamEnd: () => {},
    onThinking: () => {},
    onTool: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onApproval: () => {},
    onExit: () => {}
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CLI/TUI auth, default preservation, and provider unification", () => {
  it("preserves global default on secondary login and setup, switches with --default, and repairs on logout", async () => {
    const home = makeTempDir("omega-defaults-");
    const workspace = makeTempDir("omega-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    delete env["GOOGLE_API_KEY"];
    delete env["GEMINI_API_KEY"];
    delete env["OPENROUTER_API_KEY"];
    delete env["ANTHROPIC_API_KEY"];
    delete env["OPENAI_API_KEY"];

    // 1. First login sets global default to google.
    const io1 = makeIo(env);
    expect(await loginCommand(["google", "--api-key", "--key", "test-google-key-00001"], io1)).toBe(0);
    const cfgPath = path.join(home, ".omega", "config.json");
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).backend).toBe("google");

    // 2. Second login without --default preserves google and informs the user.
    const io2 = makeIo(env);
    expect(await loginCommand(["openrouter", "--api-key", "--key", "test-openrouter-key-0001"], io2)).toBe(0);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).backend).toBe("google");
    expect(io2.out).toContain("Global default backend unchanged");

    // 3. Explicit --default switches the global default to openrouter.
    const io3 = makeIo(env);
    expect(await loginCommand(["openrouter", "--api-key", "--key", "test-openrouter-key-0001", "--default"], io3)).toBe(0);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).backend).toBe("openrouter");

    // 4. Logging out of the default provider repairs config.json to the remaining provider (google).
    const io4 = makeIo(env);
    expect(await authCommand(["logout", "openrouter"], io4)).toBe(0);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).backend).toBe("google");

    // 5. omega setup --provider openrouter keeps google as the global default.
    const prompts = ["test-openrouter-key-0002"];
    const io5 = makeIo(env, {
      isTty: true,
      workspaceRoot: workspace,
      prompt: async () => prompts.shift() ?? ""
    });
    expect(await setupCommand(["--provider", "openrouter"], io5)).toBe(0);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).backend).toBe("google");
    expect(io5.out).toContain("Global default backend unchanged");

    // 6. Keyless local server setup (ollama) also preserves existing google default unless --default is passed.
    const io6 = makeIo(env, {
      isTty: true,
      workspaceRoot: workspace,
      prompt: async () => "",
      fetch: async () => new Response(JSON.stringify({ models: [{ name: "llama3.2" }] }), { status: 200 })
    });
    expect(await setupCommand(["--provider", "ollama"], io6)).toBe(0);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).backend).toBe("google");
    expect(io6.out).toContain("Global default backend unchanged");
  });

  it("unifies providers-add accounts across --backend, setup, whoami, and auth logout (honoring OMEGA_PROVIDERS_FILE)", async () => {
    const home = makeTempDir("omega-providers-unify-");
    const workspace = makeTempDir("omega-providers-ws-");
    const customProvidersFile = path.join(home, "custom-providers.json");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_PROVIDERS_FILE: customProvidersFile
    };
    delete env["OPENROUTER_API_KEY"];

    const providerStore = new OmegaProviderStore({ env });
    await providerStore.addAccount({
      providerId: "openrouter",
      label: "default",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("test-openrouter-account-9999", "openrouter-apiKey") }
    });

    // --backend openrouter resolves via connect/backend.ts
    const resolved = await resolveConnectBackend({
      vendor: "openrouter",
      store: new OmegaConnectStore({ env }),
      env
    });
    expect(resolved.ok).toBe(true);

    // omega whoami --json lists openrouter and exits 0
    const whoamiIo = makeIo(env);
    expect(await gatewayWhoamiCommand(["--json"], whoamiIo)).toBe(0);
    const whoamiJson = JSON.parse(whoamiIo.out) as { authenticated: boolean; providers: Array<{ vendor: string }> };
    expect(whoamiJson.authenticated).toBe(true);
    expect(whoamiJson.providers.some((p) => p.vendor === "openrouter")).toBe(true);

    // omega setup --json sees openrouter as ready
    const setupIo = makeIo(env, { workspaceRoot: workspace });
    expect(await setupCommand(["--json"], setupIo)).toBe(0);
    expect(setupIo.out).toContain("openrouter");

    // omega auth logout openrouter removes the account from OMEGA_PROVIDERS_FILE
    const logoutIo = makeIo(env);
    expect(await authCommand(["logout", "openrouter"], logoutIo)).toBe(0);
    expect(await providerStore.accountsFor("openrouter")).toHaveLength(0);
  });

  it("starts chat with --model openrouter/<id> from a providers-add account alone", async () => {
    const home = makeTempDir("omega-providers-model-");
    const workspace = makeTempDir("omega-providers-model-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_PROVIDERS_FILE: path.join(home, "custom-providers.json")
    };
    delete env["OPENROUTER_API_KEY"];
    const args = ["--model", "openrouter/openai/gpt-4o-mini", "--no-society-auto"];

    // No account yet: the same flags refuse to start.
    const without = await resolveChatStartupRuntime(args, { workspace, env, isTty: false });
    expect(without.ok).toBe(false);

    await new OmegaProviderStore({ env }).addAccount({
      providerId: "openrouter",
      label: "default",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("test-openrouter-account-7777", "openrouter-apiKey") }
    });
    const withAccount = await resolveChatStartupRuntime(args, { workspace, env, isTty: false });
    expect(withAccount.ok, withAccount.ok ? "" : withAccount.message).toBe(true);
  });
});

describe("TUI /login validation, alias resolution, and failed-start recovery", () => {
  it("rejects /login typo-provider without opening an overlay and resolves /login gemini to google", async () => {
    const switchModel = vi.fn(async () => ({ ok: true as const, vendor: "openrouter", model: "openai/gpt-4o-mini", providerId: "openrouter" }));
    const loginApiKey = vi.fn(async (vendor: string) => ({ ok: true as const, vendor }));
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start: async (h) => {
        handlers = h;
        h.onStatus({ model: "claude-sonnet-4-6", vendor: "anthropic", busy: false, statusLabel: "ready" });
      },
      submit: () => {},
      dispatchSlash: () => {},
      interrupt: () => {},
      stop: async () => ({ ok: true }),
      resolveApproval: () => {},
      switchModel,
      loginApiKey,
      hasStartupFailure: () => false
    };

    const app = render(
      React.createElement(ChatApp, {
        controller,
        initialStatus: { model: "claude-sonnet-4-6", vendor: "anthropic", mode: "default", sandbox: false, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" },
        theme: defaultTuiTheme
      })
    );
    await waitTick(100);
    expect(handlers).toBeDefined();

    // /login typo-provider prints unsupported vendor error and opens no overlay
    app.stdin.write("/login typo-provider\r");
    await waitTick(100);
    const frameTypo = app.lastFrame() ?? "";
    expect(frameTypo).toContain("Unsupported vendor");
    expect(frameTypo).toContain("Supported vendors:");
    expect(frameTypo).not.toContain("Use an API key");

    // /login gemini resolves alias to canonical google
    app.stdin.write("/login gemini\r");
    await waitTick(100);
    const frameGemini = app.lastFrame() ?? "";
    expect(frameGemini).toContain('connect "google"');

    app.unmount();
  });

  it("refuses /mode, /browser, and /model after failed startup and exposes plain omega chat restart", async () => {
    const home = makeTempDir("omega-failstart-");
    const workspace = makeTempDir("omega-failstart-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    delete env["OPENROUTER_API_KEY"];
    delete env["ANTHROPIC_API_KEY"];
    delete env["OPENAI_API_KEY"];

    const controller = createLiveTuiController({
      args: ["--backend", "openrouter"],
      workspaceRoot: workspace,
      io: { env, stdout: { write: () => true } }
    });

    const systemMessages: string[] = [];
    await controller.start({
      onMessage: (m) => { if (m.role === "system") systemMessages.push(m.text); },
      onStatus: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onThinking: () => {},
      onTool: () => {},
      onModelOptions: () => {},
      onApproval: () => {},
      onExit: () => {}
    });

    expect(controller.hasStartupFailure?.()).toBe(true);
    expect(systemMessages.join("\n")).toContain("omega chat");

    // /model switch refuses cleanly instead of returning ok
    const sw = await controller.switchModel?.("openrouter", "openai/gpt-4o-mini");
    expect(sw?.ok).toBe(false);

    // /mode and /browser are no-ops in failed-start state
    const initialMode = controller.permissionMode?.();
    controller.setPermissionMode?.("plan");
    expect(controller.permissionMode?.()).toBe(initialMode);
    expect(controller.cyclePermissionMode?.()).toBe(initialMode);

    const initialBrowser = controller.browserAutonomy?.();
    controller.setBrowserAutonomy?.("approve");
    expect(controller.browserAutonomy?.()).toBe(initialBrowser);

    await controller.stop();
  });

  it("refuses /git in the offline bridge and cancels a bridged slash on AbortSignal", async () => {
    expect(offlineSlashRefusal("/git fetch")).toContain("requires an active session");
    expect(offlineSlashRefusal("/run sleep 600")).toContain("requires an active session");

    const ac = new AbortController();
    const pending = dispatchBackendSlashCommand("/status", {
      workspaceRoot: "/tmp",
      signal: ac.signal,
      run: () => new Promise<number>(() => {})
    });
    ac.abort();
    expect(await pending).toContain("cancelled");
  });

  it("after a failed start, /run, /test, /lint and /git are refused by the controller and spawn nothing", async () => {
    const home = makeTempDir("omega-failstart-exec-");
    const workspace = makeTempDir("omega-failstart-exec-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    delete env["OPENROUTER_API_KEY"];

    const controller = createLiveTuiController({
      args: ["--backend", "openrouter"],
      workspaceRoot: workspace,
      io: { env, stdout: { write: () => true } }
    });
    const messages: TuiMessage[] = [];
    await controller.start(failedStartHandlers(messages));
    expect(controller.hasStartupFailure?.()).toBe(true);

    const bridge = vi.mocked(dispatchBackendSlashCommand);
    bridge.mockClear();
    const marker = path.join(workspace, "run-marker.txt");
    const before = messages.length;
    for (const cmd of [`/run touch ${marker}`, "/test", "/lint", "/git init"]) {
      controller.dispatchSlash!(cmd);
    }
    await waitTick(300);

    const replies = messages.slice(before).filter((m) => m.role === "system").map((m) => m.text);
    expect(replies).toHaveLength(4);
    for (const [i, token] of ["/run", "/test", "/lint", "/git"].entries()) {
      expect(replies[i], token).toContain(`${token} requires an active session`);
    }
    // Nothing reached the offline bridge (which would run a fresh command pass), and nothing ran.
    expect(bridge).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(workspace, ".git"))).toBe(false);

    await controller.stop();
  });

  it("retryStart('echo') recovers a failed start in process: mode reads back and a turn replies", async () => {
    const home = makeTempDir("omega-retrystart-");
    const workspace = makeTempDir("omega-retrystart-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    delete env["OPENROUTER_API_KEY"];

    const controller = createLiveTuiController({
      args: ["--backend", "openrouter"],
      workspaceRoot: workspace,
      io: { env, stdout: { write: () => true } }
    });
    const messages: TuiMessage[] = [];
    let streamed = "";
    await controller.start(failedStartHandlers(messages, (text) => { streamed += text; }));
    expect(controller.hasStartupFailure?.()).toBe(true);

    const retried = await controller.retryStart!("echo");
    expect(retried).toEqual({ ok: true });
    expect(controller.hasStartupFailure?.()).toBe(false);

    controller.setPermissionMode?.("plan");
    expect(controller.permissionMode?.()).toBe("plan");

    controller.submit("hello probe");
    const replyText = (): string =>
      `${streamed}\n${messages.filter((m) => m.role === "assistant").map((m) => m.text).join("\n")}`;
    await vi.waitFor(() => expect(replyText()).toContain("Echo: hello probe"), { timeout: 30_000 });

    if (controller.shutdown !== undefined) {
      await controller.shutdown();
    } else {
      await controller.stop();
    }
  }, 60_000);
});

describe("Staged-diff card full totals and truncation notice through state reducer", () => {
  it("preserves +2000 for src/long.ts and +1 for src/sum.ts with visible truncation notice when diff exceeds 16,384 chars", () => {
    const longBody = Array.from({ length: 2000 }, (_, i) => `+export const line_${i + 1} = ${i + 1};`).join("\n");
    const fullDiff = [
      "diff --git a/src/long.ts b/src/long.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/long.ts",
      "@@ -0,0 +1,2000 @@",
      longBody,
      "diff --git a/src/sum.ts b/src/sum.ts",
      "--- a/src/sum.ts",
      "+++ b/src/sum.ts",
      "@@ -1,1 +1,2 @@",
      " export const a = 1;",
      "+export const b = 2;"
    ].join("\n");
    expect(fullDiff.length).toBeGreaterThan(MAX_SETTLED_TOOL_CARD_CHARS);

    const s0 = initialTuiState({ model: "echo", mode: "default", sandbox: false, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" });
    const s1 = applyTuiEvent(
      applyTuiEvent(s0, {
        type: "tool",
        tool: { id: "diff-1", name: "diff", state: "ok", detail: "staged", output: fullDiff }
      }),
      { type: "streamEnd" }
    );
    const toolMsg = s1.messages.find((m) => m.role === "tool");
    expect(toolMsg?.tool?.diffTruncated).toBe(true);
    expect(toolMsg?.tool?.diffSummary?.files.map((f) => f.path)).toEqual(["src/long.ts", "src/sum.ts"]);
    expect(toolMsg?.tool?.diffSummary?.files[0]?.added).toBe(2000);
    expect(toolMsg?.tool?.diffSummary?.files[1]?.added).toBe(1);

    const rendered = render(
      React.createElement(MessageLine, { message: toolMsg!, theme: defaultTuiTheme, columns: 120 })
    );
    const frame = rendered.lastFrame() ?? "";
    expect(frame).toContain("src/long.ts");
    expect(frame).toContain("src/sum.ts");
    expect(frame).toContain("+2000");
    expect(frame).toContain("+1");
    expect(frame).toContain("preview truncated");
    rendered.unmount();
  });
});

describe("omega update channel classification and npm/Homebrew --check", () => {
  it("classifies installer receipt as npm-bundle and Homebrew Cellar as homebrew", () => {
    expect(
      classifyInstall({
        entryPath: "/home/user/.omega/install/node_modules/@omega/cli/omega.mjs",
        nearestPackage: { name: "@omega/cli", version: "1.0.0", bin: { omega: "./omega.mjs" }, publishedAs: "@future-agi/omega" },
        ownedByInstaller: true
      })
    ).toEqual({ kind: "npm-bundle", version: "1.0.0" });

    const brewMethod = classifyInstall({
      entryPath: "/opt/homebrew/Cellar/omega/1.0.0/libexec/lib/node_modules/@future-agi/omega/omega.mjs",
      nearestPackage: { name: "@future-agi/omega", version: "1.0.0", bin: { omega: "./omega.mjs" }, publishedAs: "@future-agi/omega" },
      ownedByInstaller: false,
      homebrewKeg: { prefix: "/opt/homebrew", kegVersion: "1.0.0" }
    });
    expect(brewMethod).toEqual({ kind: "homebrew", formula: "future-agi/tap/omega", version: "1.0.0", prefix: "/opt/homebrew" });
    expect(updateInstructionFor(brewMethod)).toContain("brew upgrade future-agi/tap/omega");
  });

  it("reports available updates and up-to-date status for npm and Homebrew --check", async () => {
    const home = makeTempDir("omega-upd-check-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };

    const brewOutdatedIo = makeIo(env);
    expect(
      await runUpdateCommand(
        ["--check"],
        brewOutdatedIo,
        { kind: "homebrew", formula: "future-agi/tap/omega", version: "1.0.0" },
        { fetchLatestVersion: async () => "1.0.1" }
      )
    ).toBe(0);
    expect(brewOutdatedIo.out).toContain("1.0.1 is available (you have 1.0.0)");
    expect(brewOutdatedIo.out).toContain("brew upgrade future-agi/tap/omega");

    const npmOutdatedIo = makeIo(env);
    expect(
      await runUpdateCommand(
        ["--check"],
        npmOutdatedIo,
        { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.0", prefix: "/usr/local" },
        { fetchLatestVersion: async () => "1.0.1" }
      )
    ).toBe(0);
    expect(npmOutdatedIo.out).toContain("1.0.1 is available (you have 1.0.0)");
    expect(npmOutdatedIo.out).toContain("npm install -g @future-agi/omega@latest");

    const npmCurrentIo = makeIo(env);
    expect(
      await runUpdateCommand(
        ["--check"],
        npmCurrentIo,
        { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1" },
        { fetchLatestVersion: async () => "1.0.1" }
      )
    ).toBe(0);
    expect(npmCurrentIo.out).toContain("up to date (1.0.1)");
  });
});
