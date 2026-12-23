import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {afterEach, describe, expect, it, vi } from "vitest";
import * as modelsDev from "../connect/models-dev.js";
import type { ModelProvider, ModelResponse, ModelStreamEvent } from "@omega/core";
import {
  buildChatStartupActionableFailure,
  chatHelpRequested,
  formatChatStartupActionableFailure,
  resolveChatStartupRuntime
} from "./startup-runtime.js";
import { formatModelWithoutBackendMessage } from "./backend-resolution.js";
import { UNUSED_CLAUDE_TOKEN_REASON } from "../connect/backend.js";
import { chatRequestedModel, formatChatModelLabel } from "./session-model-label.js";
import { safeTuiText } from "./tui/error-safety.js";

const workspaces: string[] = [];

class FixtureProvider implements ModelProvider {
  readonly id = "fixture-provider";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    return { content: "ok" };
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

describe("chat startup runtime", () => {
  afterEach(() => {
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("detects help aliases before startup work is needed", () => {
    expect(chatHelpRequested(["--help"])).toBe(true);
    expect(chatHelpRequested(["-h"])).toBe(true);
    expect(chatHelpRequested(["help"])).toBe(true);
    expect(chatHelpRequested(["--json"])).toBe(false);
  });

  it("folds config defaults while preserving explicit model flags", async () => {
    const workspace = makeWorkspace();
    writeFileSync(
      path.join(workspace, ".omega", "chat.config.json"),
      JSON.stringify({
        backend: "echo",
        model: "configured-model",
        maxRetries: 4,
        plain: true
      }),
      "utf8"
    );

    const resolved = await resolveChatStartupRuntime(["--model", "explicit-model"], {
      workspace,
      provider: new FixtureProvider(),
      stdin: emptyInput(),
      isTty: true
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.runtime.workspaceRoot).toBe(path.resolve(workspace));
    expect(resolved.runtime.json).toBe(false);
    expect(resolved.runtime.rich).toBe(false);
    expect(resolved.runtime.usingReadline).toBe(false);
    expect(resolved.runtime.provider.id).toBe("fixture-provider");
    expect(resolved.runtime.model).toBe("explicit-model");
    expect(resolved.runtime.activeProviderId).toBe("fixture-provider");
    expect(resolved.runtime.chatVendor).toBeUndefined();
    expect(resolved.runtime.liveTerminalUx).toMatchObject({
      protocol: "omega-chat-startup-live-terminal-ux/v0",
      source: "startup-runtime",
      status: "ready",
      reason: "startup-resolved",
      model: "explicit-model",
      loading: {
        phases: ["waiting", "thinking", "tool", "composing", "retrying", "blocked"],
        terminalStates: ["queued", "running", "streaming", "retrying", "blocked", "recovery"],
        startupState: "backend-ready",
        clearsBeforeStreamingText: true
      },
      streaming: {
        firstTextAction: "clear-transient-activity-line",
        finalRender: "append-missing-suffix-only",
        duplicateStreamedText: false
      },
      activeTurn: {
        active: false,
        nextTurn: 1,
        queueChip: "hidden-until-active-or-queued",
        promptText: "queue-next-turn",
        commandOnlySlash: "drain-after-active-turn",
        stopCancel: "abort-active-turn-not-queued",
        recoveryCommands: ["/activity --json", "/now --json", "/queue --json", "/retry --json", "/stop", "/cancel"]
      },
      recovery: {
        statusline: "status=recovery",
        automaticReplay: false,
        previewCommand: "/retry --json",
        modelTurnCommand: "/retry"
      },
      startupRemediation: {
        modelTurns: "allowed-after-startup",
        firstRun: ["/instructions --json", "/onboarding --json"],
        retryStartup: "retry-start"
      },
      safety: {
        receiptOnly: true,
        commandOnly: true,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(resolved.runtime.liveTerminalUx.loading.transitions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: "startup-auth-failure",
        to: "recovery",
        terminalState: "recovery"
      })
    ]));
    expect(resolved.runtime.cfgArgs).toEqual(expect.arrayContaining([
      "--model",
      "explicit-model",
      "--backend",
      "echo",
      "--max-retries",
      "4",
      "--plain"
    ]));
  });

  it("fails closed for configured connect backends with no credential", async () => {
    const workspace = makeWorkspace();
    const home = makeWorkspace();
    writeFileSync(
      path.join(workspace, ".omega", "chat.config.json"),
      JSON.stringify({ backend: "anthropic" }),
      "utf8"
    );

    const resolved = await resolveChatStartupRuntime([], {
      workspace,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.message).toContain("omega-chat-setup-required-guidance/v0");
    expect(resolved.message).toContain("startup-auth-failure");
    expect(resolved.message).toContain("provider");
    expect(resolved.message).toContain("auth");
    expect(resolved.message).toContain("sandbox");
    expect(resolved.message).toContain("apps");
    expect(resolved.message).toContain("omega setup");
    expect(resolved.message).toContain("omega-chat-setup-activation-handoff/v0");
    expect(resolved.message).toContain("omega chat --backend anthropic --model");
    expect(resolved.message).toContain("/setup check --json | /setup verify --json | /setup smoke --json");
    expect(resolved.message).toContain("live terminal UX:");
    expect(resolved.message).toContain("waiting -> thinking -> tool -> composing -> retrying -> blocked");
    expect(resolved.message).toContain("queued -> running -> streaming -> retrying -> blocked -> recovery");
    expect(resolved.message).toContain("preview /retry --json | run /retry");
    expect(resolved.message).toContain("/instructions --json then /onboarding --json");
    expect(resolved.message).toContain("retry-start");
    expect(resolved.message).toContain("ANTHROPIC_API_KEY");
    expect(resolved.message).toContain("no secret reads");
    expect(resolved.message).not.toMatch(/sk-ant|redacted-fixture/);
    expect(resolved.context.liveTerminalUx).toMatchObject({
      status: "recovery",
      reason: "startup-auth-failure",
      startupRemediation: {
        modelTurns: "blocked-until-setup",
        firstRun: ["/instructions --json", "/onboarding --json"],
        setup: ["/setup check --json", "/setup verify --json", "/setup smoke --json"],
        retryStartup: "retry-start"
      }
    });
  });

  it("BLOCKER 1 — --backend vertex fails closed with the house default model and no shim wording", async () => {
    const workspace = makeWorkspace();
    const home = makeWorkspace();

    const resolved = await resolveChatStartupRuntime(["--backend", "vertex"], {
      workspace,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    // The default model on a failed vertex start must be the house model, not a stray other-vendor id.
    expect(resolved.context.model).toBe("gemini-3.5-flash");
    expect(resolved.context.backend).toBe("vertex");
    expect(resolved.message).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(resolved.message.toLowerCase()).not.toContain("unknown custom provider");
    expect(resolved.actionable.summary.toLowerCase()).not.toContain("unknown custom provider");
  });

  it("the unknown-backend picker lists vertex once it is a real backend", async () => {
    const workspace = makeWorkspace();
    const home = makeWorkspace();

    const resolved = await resolveChatStartupRuntime(["--backend", "not-a-real-backend"], {
      workspace,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.message).toContain("vertex");
  });

  it("resolves a configured custom backend at startup", async () => {
    const workspace = makeWorkspace();
    const providersFile = writeCustomProvidersFile(workspace);

    const resolved = await resolveChatStartupRuntime(["--backend", "local-llama", "--model", "mixtral-8x7b"], {
      workspace,
      env: {
        OMEGA_PROVIDERS_FILE: providersFile,
        LOCAL_LLAMA_KEY: "redacted-fixture"
      } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.runtime.chatVendor).toBeUndefined();
    expect(resolved.runtime.model).toBe("mixtral-8x7b");
    expect(resolved.runtime.provider.id).toBe("mixtral-8x7b");
    expect(resolved.runtime.activeProviderId).toBe("mixtral-8x7b");
    expect(resolved.runtime.liveTerminalUx).toMatchObject({
      status: "ready",
      reason: "startup-resolved",
      backend: "local-llama",
      model: "mixtral-8x7b"
    });
  });

  it("fails closed for custom backends with no credential", async () => {
    const workspace = makeWorkspace();
    const providersFile = writeCustomProvidersFile(workspace);

    const resolved = await resolveChatStartupRuntime(["--backend", "local-llama"], {
      workspace,
      env: { OMEGA_PROVIDERS_FILE: providersFile } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.message).toContain("Local Llama is not configured; set LOCAL_LLAMA_KEY.");
    expect(resolved.message).toContain("omega chat --backend local-llama --model llama-3.1-70b");
    expect(resolved.message).not.toContain("echo");
    expect(resolved.context).toMatchObject({
      backend: "local-llama",
      model: "llama-3.1-70b",
      liveTerminalUx: {
        status: "recovery",
        reason: "startup-auth-failure",
        backend: "local-llama",
        model: "llama-3.1-70b"
      }
    });
  });

  // Bedrock has no default model. Its card named the backend as the model, and `--model bedrock` was then sent to AWS.
  it.each<[string, readonly string[], Record<string, string>]>([
    ["no --model", [], {}],
    ["--model auto", ["--model", "auto"], {}],
    ["an empty --model", ["--model", ""], {}],
    ["a model saved for another backend", [], { backend: "openai", model: "gpt-4o" }]
  ])("--backend bedrock with %s asks for a model id instead of naming the backend as one", async (_case, args, config) => {
    const workspace = makeWorkspace();
    writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(config), "utf8");
    const start = (json: readonly string[]) => resolveChatStartupRuntime(["--backend", "bedrock", ...args, ...json], {
      workspace,
      env: { OMEGA_HOME: makeWorkspace() } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });
    const restart = "omega chat --backend bedrock --model <id>";

    const text = await start([]);
    if (text.ok) throw new Error("bedrock started without a model");
    expect(text.actionable.fixes).toEqual([{ label: "next", text: restart }]);
    expect(text.message).toContain(restart);
    expect(text.message).not.toMatch(/--model (bedrock|auto|gpt-4o|'|$)/mu);

    const json = await start(["--json"]);
    if (json.ok) throw new Error("bedrock started without a model");
    const { setupRequired } = JSON.parse(json.message);
    expect(setupRequired).toMatchObject({
      backend: "bedrock",
      model: "<id>",
      activationHandoff: {
        model: "<id>",
        restartCommand: restart,
        restartFromWorkspaceCommand: expect.stringMatching(/ --backend bedrock --model <id>$/u),
        commandSequence: { startChat: restart }
      }
    });
    expect(json.context.liveTerminalUx.model).toBe("<id>");
  });

  it("returns a typed setup-required startup receipt in json mode", async () => {
    const workspace = makeWorkspace();
    const home = makeWorkspace();
    writeFileSync(
      path.join(workspace, ".omega", "chat.config.json"),
      JSON.stringify({ backend: "anthropic" }),
      "utf8"
    );

    const resolved = await resolveChatStartupRuntime(["--json"], {
      workspace,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    const parsed = JSON.parse(resolved.message) as {
      setupRequired: {
        protocol: string;
        status: string;
        cause: string;
        backend: string;
        model: string;
        activationHandoff: {
          protocol: string;
          status: string;
          backend: string;
          model: string;
          restartCommand: string;
          restartFromWorkspaceCommand: string;
          nextCommand: string;
          commandSequence: {
            inspect: string[];
            configure: string[];
            verify: string[];
            optionalLive: string[];
            startChat: string;
          };
          safety: {
            runsCommands: boolean;
            commandExecution: boolean;
            readsSecrets: boolean;
            liveNetwork: boolean;
            modelTurn: boolean;
            secretsPrinted: boolean;
            liveSmokeRequiresExplicitFlag: boolean;
          };
        };
        actions: Record<string, { command: string; alternatives: string[] }>;
        safety: { readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
      };
      startupLiveTerminalUx: {
        protocol: string;
        status: string;
        reason: string;
        loading: { phases: readonly string[]; terminalStates: readonly string[]; clearsBeforeStreamingText: boolean };
        streaming: { firstTextAction: string; finalRender: string; duplicateStreamedText: boolean };
        activeTurn: { promptText: string; commandOnlySlash: string; stopCancel: string; recoveryCommands: readonly string[] };
        recovery: {
          statusline: string;
          automaticReplay: boolean;
          previewCommand: string;
          modelTurnCommand: string;
          inspect: readonly string[];
        };
        startupRemediation: {
          modelTurns: string;
          firstRun: readonly string[];
          setup: readonly string[];
          retryStartup: string;
        };
        safety: { receiptOnly: boolean; liveNetwork: boolean; modelTurn: boolean };
      };
    };
    expect(parsed.setupRequired).toMatchObject({
      protocol: "omega-chat-setup-required-guidance/v0",
      status: "setup-required",
      cause: "startup-auth-failure",
      backend: "anthropic",
      actions: {
        provider: expect.objectContaining({ command: "/setup bootstrap --write --yes --json" }),
        auth: expect.objectContaining({
          command: "/login --json",
          alternatives: expect.arrayContaining(["omega login anthropic --api-key", "omega auth login --anthropic --api-key", "set ANTHROPIC_API_KEY in the chat environment", "omega setup"])
        }),
        sandbox: expect.objectContaining({ command: "/setup verify --json" }),
        apps: expect.objectContaining({ command: "/apps --json" })
      },
      safety: {
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.setupRequired.activationHandoff).toEqual(expect.objectContaining({
      protocol: "omega-chat-setup-activation-handoff/v0",
      status: "not-run",
      backend: "anthropic",
      model: parsed.setupRequired.model,
      restartCommand: `omega chat --backend anthropic --model ${parsed.setupRequired.model}`,
      nextCommand: "/instructions --json",
      commandSequence: expect.objectContaining({
        inspect: ["/setup next --json", "/setup progress --json", "/setup bootstrap --json"],
        configure: expect.arrayContaining(["/instructions --json", "/onboarding --json", "/setup wizard", "omega setup", "/setup apply --answers .omega/setup.answers.json --yes --json"]),
        verify: ["/setup check --json", "/setup verify --json", "/setup smoke --json"],
        optionalLive: ["/setup smoke --live --json"],
        startChat: `omega chat --backend anthropic --model ${parsed.setupRequired.model}`
      }),
      safety: expect.objectContaining({
        runsCommands: false,
        commandExecution: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        secretsPrinted: false,
        liveSmokeRequiresExplicitFlag: true
      })
    }));
    expect(parsed.setupRequired.activationHandoff.restartFromWorkspaceCommand).toContain("omega chat --workspace ");
    expect(parsed.setupRequired.activationHandoff.restartFromWorkspaceCommand).toContain("--backend anthropic");
    expect(parsed.startupLiveTerminalUx).toMatchObject({
      protocol: "omega-chat-startup-live-terminal-ux/v0",
      status: "recovery",
      reason: "startup-auth-failure",
      loading: {
        phases: ["waiting", "thinking", "tool", "composing", "retrying", "blocked"],
        terminalStates: ["queued", "running", "streaming", "retrying", "blocked", "recovery"],
        clearsBeforeStreamingText: true
      },
      streaming: {
        firstTextAction: "clear-transient-activity-line",
        finalRender: "append-missing-suffix-only",
        duplicateStreamedText: false
      },
      activeTurn: {
        promptText: "queue-next-turn",
        commandOnlySlash: "drain-after-active-turn",
        stopCancel: "abort-active-turn-not-queued",
        recoveryCommands: ["/activity --json", "/now --json", "/queue --json", "/retry --json", "/stop", "/cancel"]
      },
      recovery: {
        statusline: "status=recovery",
        automaticReplay: false,
        previewCommand: "/retry --json",
        modelTurnCommand: "/retry"
      },
      startupRemediation: {
        modelTurns: "blocked-until-setup",
        firstRun: ["/instructions --json", "/onboarding --json"],
        setup: ["/setup check --json", "/setup verify --json", "/setup smoke --json"],
        retryStartup: "retry-start"
      },
      safety: {
        receiptOnly: true,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.startupLiveTerminalUx.recovery.inspect).toEqual(expect.arrayContaining([
      "/activity --json",
      "/now --json",
      "/queue --json",
      "/status --json"
    ]));
  });

  it("resolves catalog aliases for Connect backends", async () => {
    const workspace = makeWorkspace();
    const home = makeWorkspace();
    writeFileSync(
      path.join(workspace, ".omega", "chat.config.json"),
      JSON.stringify({ backend: "gemini" }),
      "utf8"
    );

    const resolved = await resolveChatStartupRuntime([], {
      workspace,
      env: {
        OMEGA_HOME: home,
        GEMINI_API_KEY: "redacted-fixture"
      } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.runtime.chatVendor).toBe("google");
    expect(resolved.runtime.model).toBe("gemini-3.5-flash-lite");
    expect(resolved.runtime.provider.id).toBe("gemini-3.5-flash-lite");
  });

  it("keeps the requested backend name alongside the catalog-resolved one", async () => {
    const workspace = makeWorkspace();

    // `codex` is a catalog alias of the openai vendor. The injected provider short-circuits
    // credential resolution so the launch args are the only thing under test.
    const resolved = await resolveChatStartupRuntime(["--backend", "codex"], {
      workspace,
      provider: new FixtureProvider(),
      stdin: emptyInput(),
      isTty: true
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    // The resolved route canonicalizes to the catalog vendor…
    expect(resolved.runtime.liveTerminalUx.backend).toBe("openai");
    // …while the launch-requested name survives for benchmark route witnesses, which attest the
    // campaign's DECLARED backend (the resolved identity rides in the witness's provider fields).
    expect(resolved.runtime.requestedBackend).toBe("codex");
  });

  it("leaves requestedBackend undefined when no backend was named", async () => {
    const workspace = makeWorkspace();

    const resolved = await resolveChatStartupRuntime([], {
      workspace,
      provider: new FixtureProvider(),
      stdin: emptyInput(),
      isTty: true
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.runtime.requestedBackend).toBeUndefined();
  });

  it("an unknown --model is a catalog miss at the top of the failure, not a silent /login wall", async () => {
    const workspace = makeWorkspace();
    const home = makeWorkspace();
    writeFileSync(path.join(home, "groq.key"), "gsk-test", "utf8");
    writeFileSync(
      path.join(home, "models-dev.json"),
      JSON.stringify({
        fetchedAt: 1,
        api: {
          groq: {
            id: "groq",
            models: { "openai/gpt-oss-20b": { id: "openai/gpt-oss-20b" } }
          }
        }
      }),
      "utf8"
    );

    // groq, not openrouter: openrouter is a passthrough provider and exempt from catalog validation.
    const resolved = await resolveChatStartupRuntime(
      ["--backend", "groq", "--model", "no-such-model-xyz"],
      {
        workspace,
        env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
        stdin: emptyInput(),
        isTty: false
      }
    );

    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.message.startsWith('Unknown model "no-such-model-xyz"')).toBe(true);
    expect(resolved.message).toContain("/model");
    expect(resolved.message).toContain("omega models");
    expect(resolved.message).toContain("drop --model");
  });
});

function makeWorkspace(): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-chat-startup-"));
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  workspaces.push(workspace);
  return workspace;
}

function writeCustomProvidersFile(workspace: string): string {
  const providersFile = path.join(workspace, "providers.json");
  writeFileSync(
    providersFile,
    JSON.stringify({
      providers: [
        {
          id: "local-llama",
          label: "Local Llama",
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:1234/v1",
          apiKeyEnv: "LOCAL_LLAMA_KEY",
          defaultModel: "llama-3.1-70b",
          models: ["llama-3.1-70b", "mixtral-8x7b"]
        }
      ]
    }),
    "utf8"
  );
  return providersFile;
}

describe("the house model's startup failure is readable and actionable", () => {
  // Measured on a live PTY run of `omega chat --backend vertex` with no credential (2026-08-19): the one
  // actionable line on screen read `set: GOOGLE_APPLICATION_CREDENTIALS=[redacted]`. The TUI renders this
  // card through `safeTuiText`, whose credential-assignment rule matches `<…CREDENTIALS>=<value>` — so the
  // product redacted its own instructions. These tests pin BOTH halves of the fix: the right advice, and
  // advice that survives the redactor the surface actually applies.
  const VERTEX_DETAIL =
    "No Vertex service-account credential found. Set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS to the path of a " +
    "Google Cloud service-account JSON key file (see `gcloud iam service-accounts keys create`), then " +
    "retry `omega chat --backend vertex`.";

  function vertexFailure() {
    return buildChatStartupActionableFailure({
      backend: "vertex",
      model: "gemini-3.5-flash",
      detail: VERTEX_DETAIL
    });
  }

  it("names the service-account key file instead of offering an API key or a login", () => {
    const text = formatChatStartupActionableFailure(vertexFailure());
    expect(text).toContain("GOOGLE_APPLICATION_CREDENTIALS at your Google service-account JSON key file");
    expect(text).toContain("gcloud iam service-accounts keys create");
    expect(text).toContain("GOOGLE_CLOUD_PROJECT");
    // The two dead ends for a service-account backend.
    expect(text).not.toContain("--api-key");
    expect(text).not.toContain("omega connect vertex");
  });

  it("every line survives the TUI's own redaction unchanged — no [redacted] where the fix should be", () => {
    const actionable = vertexFailure();
    // Exactly how live-controller.ts composes the card before handing it to the TUI.
    const composed = [
      actionable.summary,
      ...actionable.fixes.map((fix) => (fix.label.length > 0 ? `${fix.label}: ${fix.text}` : fix.text))
    ];
    for (const line of composed) {
      expect(safeTuiText(line)).toBe(line);
    }
    expect(composed.join("\n")).not.toContain("[redacted]");
  });

  it("an api-key backend still gets api-key advice (the service-account branch is not a blanket change)", () => {
    const text = formatChatStartupActionableFailure(buildChatStartupActionableFailure({
      backend: "groq",
      model: "openai/gpt-oss-20b",
      detail: "no credential"
    }));
    expect(text).toContain("GROQ_API_KEY");
    expect(text).not.toContain("service-account");
  });
});

describe("the gateway's startup failure names the endpoint it needs", () => {
  // OMEGA_CHAT_LIVE with no OMEGA_MODEL_BASE_URL: the card said "set OMEGA_MODEL_API_KEY=… in this shell", which does
  // not start the gateway.
  const failure = buildChatStartupActionableFailure({
    backend: "gateway",
    model: "omega-default",
    detail: "The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, OMEGA_MODEL_API_KEY), or choose another backend with --backend."
  });

  it("says to set OMEGA_MODEL_BASE_URL, names the gateway, and the line survives the TUI's redaction", () => {
    const text = formatChatStartupActionableFailure(failure);
    expect(failure.summary).toMatch(/^gateway could not start — /u);
    expect(text).toContain("set OMEGA_MODEL_BASE_URL to an OpenAI-compatible endpoint (and OMEGA_MODEL_API_KEY when it needs a key)");
    expect(text).not.toContain("OMEGA_MODEL_API_KEY=");
    for (const fix of failure.fixes) expect(safeTuiText(`${fix.label}: ${fix.text}`)).toBe(`${fix.label}: ${fix.text}`);
  });
});

async function* emptyInput(): AsyncIterableIterator<string> {
  return;
}

describe("a startup failure card is short, names the problem once, and gives one next action", () => {
  // Measured in the real TUI: an unknown --model printed twice and told a signed-in user
  // "sign in: omega connect openai / or set OPENAI_API_KEY"; an unknown --backend printed an 8-line
  // card whose "then run" line even carried `--model bogus` (the typed backend, not a model).
  const lines = (failure: ReturnType<typeof buildChatStartupActionableFailure>): readonly string[] =>
    formatChatStartupActionableFailure(failure).split("\n").filter((line) => line.trim().length > 0);

  it("an unknown model is a catalog miss: no sign-in advice, one restart action", () => {
    const failure = buildChatStartupActionableFailure({
      backend: "openai",
      model: "gpt-bogus-9",
      detail: 'Unknown model "gpt-bogus-9" for provider "openai". Fix: drop --model, type /model to pick one, or run `omega models` to see the catalog.',
    });
    const text = lines(failure).join("\n");
    expect(failure.summary).toContain('"gpt-bogus-9"');
    expect(failure.summary).toContain("openai");
    expect(failure.summary).not.toContain("Fix:");
    expect(text).toContain("without --model");
    expect(text).toContain("omega models");
    expect(text).not.toMatch(/sign in|omega connect|OPENAI_API_KEY|setup check/u);
    expect(lines(failure).length).toBeLessThanOrEqual(4);
  });

  it("an unknown backend lists the real names on one line and never invents a --model", () => {
    const failure = buildChatStartupActionableFailure({
      backend: "bogus",
      model: "bogus",
      detail: "unknown custom provider: bogus",
    });
    const text = lines(failure).join("\n");
    // "bogus" is near no backend, so the card does not show it; a near typo still is.
    expect(failure.summary).toBe("no backend: the backend name given (not shown)");
    expect(buildChatStartupActionableFailure({ backend: "opneai", model: "m", detail: "unknown custom provider: opneai" }).summary).toBe('no backend named "opneai"');
    expect(text).toContain("vertex");
    expect(text).toContain("openai");
    expect(text).not.toContain("--model bogus");
    expect(lines(failure).length).toBeLessThanOrEqual(5);
  });

  it("a --model with no backend names the missing backend (not echo) and the <vendor>:<model> form", () => {
    const failure = buildChatStartupActionableFailure({
      backend: "echo",
      model: "gpt-4o-mini",
      detail: formatModelWithoutBackendMessage("gpt-4o-mini"),
    });
    const text = lines(failure).join("\n");
    expect(failure.summary).toBe("--model gpt-4o-mini names no backend, and none is configured");
    expect(failure.fixes[0]).toMatchObject({ label: "next" });
    expect(text).toContain("--model <vendor>:gpt-4o-mini");
    expect(text).toContain("--backend <vendor> --model gpt-4o-mini");
    expect(text).not.toMatch(/echo could not start|<vendor>\/<model>|then run/u);
  });

  it("a one-letter backend typo leads with the corrected command", () => {
    const failure = buildChatStartupActionableFailure({
      backend: "opneai",
      model: "gpt-5",
      detail: "unknown custom provider: opneai",
    });
    expect(failure.fixes[0]?.text).toContain("--backend openai");
  });

  it("a missing credential names the vendor, /login, and stays under six lines", () => {
    const failure = buildChatStartupActionableFailure({
      backend: "openrouter",
      model: "openrouter/auto",
      detail: "No openrouter credential found. Run `omega setup` for guided setup, `omega login openrouter --api-key`, set OPENROUTER_API_KEY, or drop the key in /home/x/.omega/openrouter.key.",
    });
    const text = lines(failure).join("\n");
    expect(failure.summary).toBe("openrouter could not start — No openrouter credential found.");
    expect(text).toContain("/login");
    expect(text).toContain("omega connect openrouter");
    expect(lines(failure).length).toBeLessThanOrEqual(5);
  });

  it("a quarantined Claude subscription token points directly to claude-code and token removal", () => {
    const failure = buildChatStartupActionableFailure({
      backend: "anthropic",
      model: "claude-opus-5-5",
      detail: UNUSED_CLAUDE_TOKEN_REASON
    });
    const text = lines(failure).join("\n");
    expect(text).toContain("omega login --reuse --default");
    expect(text).toContain("omega chat --backend claude-code");
    expect(text).toContain("omega auth logout --claude-token");
    expect(lines(failure).length).toBeLessThanOrEqual(5);
  });
});

describe("the session's model is the id the backend resolved, with the name typed beside it", () => {
  // The key file holds a fixture built from constants, which must never reach a label or a refusal. No models.dev cache
  // unless a case writes one, so nothing is fetched and the catalog check stays off.
  const FIXTURE_KEY = ["fixture", "label", "credential"].join("-");
  function labelHome(): string {
    const home = makeWorkspace();
    writeFileSync(path.join(home, "anthropic.key"), FIXTURE_KEY, "utf8");
    writeFileSync(path.join(home, "openai.key"), FIXTURE_KEY, "utf8");
    return home;
  }
  async function launch(home: string, args: readonly string[]) {
    return await resolveChatStartupRuntime(args, {
      workspace: makeWorkspace(),
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      stdin: emptyInput(),
      isTty: false
    });
  }

  it("--backend anthropic --model fable runs claude-fable-5-1 and keeps `fable` as the name typed (at 6b5988032 the model was `fable`)", async () => {
    const home = labelHome();
    for (const [backend, typed, id] of [
      ["anthropic", "fable", "claude-fable-5-1"],
      ["anthropic", "opus", "claude-opus-5-5"],
      ["openai", "GPT-4O", "gpt-4o"]
    ] as const) {
      const resolved = await launch(home, ["--backend", backend, "--model", typed]);
      expect(resolved.ok, typed).toBe(true);
      if (!resolved.ok) continue;
      expect.soft(resolved.runtime.model, typed).toBe(id);
      expect.soft(resolved.runtime.requestedModel, typed).toBe(typed);
      expect.soft(resolved.runtime.liveTerminalUx.model, typed).toBe(id);
      expect.soft(resolved.runtime.provider.id, typed).toBe(id);
      expect.soft(formatChatModelLabel(resolved.runtime.model, resolved.runtime.requestedModel)).toBe(`${id} (from ${typed})`);
      expect(JSON.stringify(resolved.runtime.liveTerminalUx)).not.toContain(FIXTURE_KEY);
    }
  });

  it("control: a full id typed as itself, a route that names the id, and no --model have no typed name", async () => {
    const home = labelHome();
    for (const [args, id] of [
      [["--backend", "anthropic", "--model", "claude-fable-5-1"], "claude-fable-5-1"],
      [["--backend", "openai", "--model", "gpt-5.5"], "gpt-5.5"],
      [["--backend", "anthropic"], "claude-opus-5-5"]
    ] as const) {
      const resolved = await launch(home, args);
      expect(resolved.ok, args.join(" ")).toBe(true);
      if (!resolved.ok) continue;
      expect.soft(resolved.runtime.model, args.join(" ")).toBe(id);
      expect.soft(resolved.runtime.requestedModel, args.join(" ")).toBeUndefined();
      expect.soft(formatChatModelLabel(resolved.runtime.model, resolved.runtime.requestedModel)).toBe(id);
    }
    // A route ref names the id with its provider: the session keeps the ref, as before, and shows no suffix.
    expect(chatRequestedModel("anthropic/claude-fable-5-1", "claude-fable-5-1")).toBeUndefined();
  });

  it("control: an injected provider (no resolved id) keeps the --model value as the session's model", async () => {
    const resolved = await resolveChatStartupRuntime(["--model", "fable"], {
      workspace: makeWorkspace(),
      provider: new FixtureProvider(),
      stdin: emptyInput(),
      isTty: true
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.runtime.model).toBe("fable");
    expect(resolved.runtime.requestedModel).toBeUndefined();
  });

  it("LOW-1: a shorthand whose id the catalog lacks keeps '(the shorthand \"fable\" names it)' on the startup card and its lifted line", async () => {
    const home = labelHome();
    // Simulate a catalog (both disk cache and bundled fallback) listing only claude-opus-4-8, so `fable` is refused.
    const spy = vi.spyOn(modelsDev, "catalogModelIdsForVendor").mockReturnValue(["claude-opus-4-8"]);
    writeFileSync(
      path.join(home, "models-dev.json"),
      JSON.stringify({ fetchedAt: 1, api: { anthropic: { id: "anthropic", models: { "claude-opus-4-8": { id: "claude-opus-4-8" } } } } }),
      "utf8"
    );
    let resolved;
    try {
      resolved = await launch(home, ["--backend", "anthropic", "--model", "fable"]);
    } finally {
      spy.mockRestore();
    }
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    const clause = 'model "claude-fable-5-1" is not available on anthropic (the shorthand "fable" names it)';
    expect(resolved.actionable.summary).toBe(clause);
    expect(formatChatStartupActionableFailure(resolved.actionable)).toContain(`✗ ${clause}`);
    // The text start lifts the resolver's line above the receipt, clause included.
    expect(resolved.message.split("\n")[0]).toBe('Unknown model "claude-fable-5-1" for provider "anthropic" (the shorthand "fable" names it)');
    expect(resolved.message).not.toContain(FIXTURE_KEY);
  });

  it("control: an unknown name's card is unchanged (no shorthand clause)", () => {
    const failure = buildChatStartupActionableFailure({
      backend: "anthropic",
      model: "fabel",
      detail: 'Unknown model "fabel" for provider "anthropic". Fix: drop --model, type /model to pick one, or run `omega models` to see the catalog.'
    });
    expect(failure.summary).toBe('model "fabel" is not available on anthropic');
  });
});
