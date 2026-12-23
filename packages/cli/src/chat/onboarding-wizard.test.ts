import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HOUSE_PROVIDER_BACKEND, connectConfiguredVendors, connectConfiguredVendorAuthModes, detectProviders, houseProviderStatus, onboardingWizardActiveStep, runOnboarding, setupRecapModelLine } from "./onboarding-wizard.js";
import { CONNECT_VENDORS } from "../connect/backend.js";
import { CONNECTOR_CATALOG, WITHDRAWN_CONNECTORS } from "./connector-recipes.generated.js";
import { connectorExampleLabels, joinExampleLabels } from "./connector-examples.js";
import { WIZARD_STEP_COUNT } from "./tui/components/OnboardingWizard.js";
import { pickChatConfig, projectChatConfigPath, readJsonFileSafely } from "./config.js";
import type { ChatCommandIo } from "./types.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { io: ChatCommandIo; text: () => string } {
  const buffer: string[] = [];
  return {
    io: { stdout: { write: (v: string) => (buffer.push(v), true) } },
    text: () => buffer.join("")
  };
}

describe("onboarding provider detection", () => {
  it("marks a vendor configured from an env API key", () => {
    const providers = detectProviders({ ANTHROPIC_API_KEY: "sk-x" } as NodeJS.ProcessEnv, new Set());
    const anthropic = providers.find((p) => p.vendor === "anthropic")!;
    expect(anthropic.configured).toBe(true);
    expect(anthropic.via).toBe("env");
    expect(providers.find((p) => p.vendor === "openai")!.configured).toBe(false);
  });

  it("marks a vendor configured from a Connect credential, preferring 'connect' as the source", () => {
    const providers = detectProviders({} as NodeJS.ProcessEnv, new Set(["openai"]));
    const openai = providers.find((p) => p.vendor === "openai")!;
    expect(openai.configured).toBe(true);
    expect(openai.via).toBe("connect");
  });

  it("lists every Connect vendor PLUS the house model, house model first", () => {
    const providers = detectProviders({} as NodeJS.ProcessEnv, new Set());
    // The house model (Vertex/gemini-3.5-flash) is not a ConnectVendor, and this list is what the TUI's
    // flat numbered `/model` picker and the first-run wizard's model step render. It leads.
    expect(providers).toHaveLength(CONNECT_VENDORS.length + 1);
    expect(providers[0]!.vendor).toBe(HOUSE_PROVIDER_BACKEND);
    expect(providers.slice(1).map((p) => p.vendor)).toEqual([...CONNECT_VENDORS]);
  });

  it("keyless local vendors (Ollama/LM Studio) surface as via:'local', not auto-counted as configured", () => {
    const providers = detectProviders({} as NodeJS.ProcessEnv, new Set());
    const ollama = providers.find((p) => p.vendor === "ollama")!;
    expect(ollama.via).toBe("local");
    // Running-state is unknown at detect time, so a local server must NOT falsely read as "ready".
    expect(ollama.configured).toBe(false);
  });

  it("connectConfiguredVendors is fail-soft when the store is unreadable", () => {
    expect(connectConfiguredVendors({} as NodeJS.ProcessEnv, () => { throw new Error("no file"); }).size).toBe(0);
    expect(connectConfiguredVendors({} as NodeJS.ProcessEnv, () => '{"credentials":{"groq":{}}}').has("groq")).toBe(true);
  });

  it("advertises the Codex default (gpt-5.6-terra) for openai on the OAuth path, NOT the api-key default gpt-4o", () => {
    // The user-facing bug: the picker advertised openai's default as gpt-4o even after a Codex login,
    // and switchLiveModel passes that default EXPLICITLY → the ChatGPT-account backend rejects gpt-4o.
    const oauth = detectProviders({} as NodeJS.ProcessEnv, new Set(["openai"]), new Map([["openai", "oauth"]]));
    const openaiOauth = oauth.find((p) => p.vendor === "openai")!;
    expect(openaiOauth.defaultModel).toBe("gpt-5.6-terra");
    expect(openaiOauth.authMode).toBe("oauth");

    // An api-key openai credential keeps the standard gpt-4o default (the Codex default is oauth-only).
    const apiKey = detectProviders({ OPENAI_API_KEY: "sk-x" } as NodeJS.ProcessEnv, new Set());
    const openaiKey = apiKey.find((p) => p.vendor === "openai")!;
    expect(openaiKey.defaultModel).toBe("gpt-4o");
    expect(openaiKey.authMode).toBe("apiKey");
  });

  it("connectConfiguredVendorAuthModes reads per-vendor auth mode, fail-soft", () => {
    const modes = connectConfiguredVendorAuthModes(
      {} as NodeJS.ProcessEnv,
      () => '{"credentials":{"openai":{"authMode":"oauth"},"anthropic":{"authMode":"apiKey"}}}'
    );
    expect(modes.get("openai")).toBe("oauth");
    expect(modes.get("anthropic")).toBe("apiKey");
    expect(connectConfiguredVendorAuthModes({} as NodeJS.ProcessEnv, () => { throw new Error("no file"); }).size).toBe(0);
  });
});

describe("/getstarted wizard", () => {
  // OMEGA_HOME points at an empty dir so the dev machine's real ~/.omega/connect.json can never
  // make vendors look configured — keyless assertions must be deterministic everywhere.
  const KEYLESS_ENV = { OMEGA_HOME: path.join(os.tmpdir(), "omega-onboarding-no-creds") } as NodeJS.ProcessEnv;
  const base = { workspaceRoot: "/repo", currentModel: "echo", env: KEYLESS_ENV };

  it("mirrors the TUI wizard's step list (same conceptual sequence and count)", async () => {
    // Parity guard (QA wave C): "step n/6" copy must agree across the TUI wizard and /getstarted.
    const out = capture();
    await runOnboarding({ ...base, io: out.io, json: true }, "/getstarted --json");
    const parsed = JSON.parse(out.text().trim()) as { onboarding: { steps: string[] } };
    expect(parsed.onboarding.steps).toEqual(["welcome", "login", "model", "connect", "project", "ready"]);
    expect(parsed.onboarding.steps).toHaveLength(WIZARD_STEP_COUNT);
  });

  it("the model step lists providers with configured markers + the use hint", () => {
    const out = capture();
    runOnboarding({ ...base, io: out.io, json: false, env: { ...KEYLESS_ENV, GROQ_API_KEY: "x" } as NodeJS.ProcessEnv }, "/getstarted 3");
    expect(out.text()).toContain("setup 3/6");
    expect(out.text()).toContain("Pick your AI");
    expect(out.text()).toContain("/getstarted use <provider>");
  });

  it("the sign-in step is actionable: keyless points at /login; configured reports ready", () => {
    const keyless = capture();
    runOnboarding({ ...base, io: keyless.io, json: false }, "/getstarted login");
    expect(keyless.text()).toContain("setup 2/6");
    expect(keyless.text()).toContain("Sign in");
    expect(keyless.text()).toContain("/login");

    const configured = capture();
    runOnboarding({ ...base, io: configured.io, json: false, env: { ...KEYLESS_ENV, GROQ_API_KEY: "x" } as NodeJS.ProcessEnv }, "/getstarted login");
    expect(configured.text()).toContain("1 provider ready");
  });

  it("unconfigured provider rows point at the guided path, not a bare env var", () => {
    const out = capture();
    runOnboarding({ ...base, io: out.io, json: false }, "/getstarted 3");
    expect(out.text()).toContain("needs a key — /getstarted use");
    expect(out.text()).not.toContain("needs OPENAI_API_KEY");
  });

  it("the done step gives a progressive checklist and a clear dismissal path", async () => {
    const out = capture();
    await runOnboarding({
      ...base,
      io: out.io,
      json: false,
      env: { ...KEYLESS_ENV, GROQ_API_KEY: "x" } as NodeJS.ProcessEnv
    }, "/getstarted ready");

    expect(out.text()).toContain("Getting started");
    expect(out.text()).toContain("✓");
    expect(out.text()).toContain("/workflow · /delegate");
    expect(out.text()).toContain("/review · /handoff");
    expect(out.text()).toContain("/memory · /correct");
    expect(out.text()).toContain("/getstarted skip");
  });

  it("GATE: 'use <vendor>' PERSISTS the provider choice (execute-not-inspect)", async () => {
    const out = capture();
    const persist = vi.fn();
    await runOnboarding({ ...base, io: out.io, json: true, persist }, "/getstarted use anthropic");
    expect(persist).toHaveBeenCalledWith("/repo", "anthropic", "claude-opus-5-5");
    const parsed = JSON.parse(out.text().trim()) as { onboarding: { status: string; backend: string; persisted: boolean; setupCompleted: boolean } };
    expect(parsed.onboarding.status).toBe("provider-set");
    expect(parsed.onboarding.backend).toBe("anthropic");
    expect(parsed.onboarding.persisted).toBe(true);
    // Keyless env → the choice persists but setup is NOT claimed complete (onboarding never lies).
    expect(parsed.onboarding.setupCompleted).toBe(false);
  });

  it("'use <vendor>' with a real credential reports setup complete", async () => {
    const out = capture();
    const persist = vi.fn();
    await runOnboarding({
      ...base,
      env: { ...KEYLESS_ENV, ANTHROPIC_API_KEY: "sk-x" } as NodeJS.ProcessEnv,
      io: out.io,
      json: true,
      persist
    }, "/getstarted use anthropic");
    const parsed = JSON.parse(out.text().trim()) as { onboarding: { setupCompleted: boolean; configured: boolean } };
    expect(parsed.onboarding.configured).toBe(true);
    expect(parsed.onboarding.setupCompleted).toBe(true);
  });

  it("keyless 'use <vendor>' human output leads with the one missing step (the key)", async () => {
    const out = capture();
    const persist = vi.fn();
    await runOnboarding({ ...base, io: out.io, json: false, persist }, "/getstarted use groq");
    expect(out.text()).toContain("One thing left");
    expect(out.text()).toContain("omega login groq --api-key");
  });

  it("threads latest workflow cockpit evidence through setup receipts and human steps", async () => {
    const workflowReceipt = onboardingWorkflowReceipt();
    const out = capture();
    const persist = vi.fn();
    await runOnboarding({
      ...base,
      io: out.io,
      json: true,
      persist,
      getLastWorkflowReceipt: () => workflowReceipt
    }, "/getstarted --json");
    await runOnboarding({
      ...base,
      io: out.io,
      json: true,
      persist,
      getLastWorkflowReceipt: () => workflowReceipt
    }, "/getstarted use anthropic");

    const lines = out.text().split("\n").filter((line) => line.startsWith("{"));
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /getstarted --json before claiming setup readiness.",
      blocker: "needs setup: next action Inspect /getstarted --json before claiming setup readiness.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    };
    expect(JSON.parse(lines[0]!) as Record<string, unknown>).toMatchObject({
      onboarding: { step: "welcome", workflow: expectedWorkflow }
    });
    expect(JSON.parse(lines[1]!) as Record<string, unknown>).toMatchObject({
      onboarding: { status: "provider-set", workflow: expectedWorkflow }
    });

    const human = capture();
    await runOnboarding({
      ...base,
      io: human.io,
      json: false,
      getLastWorkflowReceipt: () => workflowReceipt
    }, "/getstarted 3");
    // Human wizard screens stay step-only — workflow evidence lives in the --json payload.
    expect(human.text()).not.toContain("Workflow:");
    expect(human.text()).toContain("Pick your AI");
  });

  it("default persistence stamps setup.completedAt ONLY for a configured provider, never echo", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-onboarding-"));
    try {
      const file = projectChatConfigPath(workspaceRoot);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({
        chat: {
          learning: true,
          setup: {
            projectId: "existing-project"
          }
        }
      })}\n`);
      const out = capture();
      await runOnboarding({
        ...base,
        env: { ...KEYLESS_ENV, ANTHROPIC_API_KEY: "sk-x" } as NodeJS.ProcessEnv,
        workspaceRoot,
        io: out.io,
        json: true,
        now: () => new Date("2026-06-29T00:00:00.000Z")
      }, "/getstarted use anthropic");

      const stored = pickChatConfig(readJsonFileSafely(file));
      expect(stored).toMatchObject({
        backend: "anthropic",
        model: "claude-opus-5-5",
        learning: true,
        setup: {
          projectId: "existing-project",
          completedAt: "2026-06-29T00:00:00.000Z"
        }
      });
      expect(stored.backend).not.toBe("echo");
      const parsed = JSON.parse(out.text().trim()) as { onboarding: { setupCompleted: boolean; completedAt: string } };
      expect(parsed.onboarding).toMatchObject({
        setupCompleted: true,
        completedAt: "2026-06-29T00:00:00.000Z"
      });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("KEYLESS default persistence records the choice as pending and never stamps completedAt", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-onboarding-"));
    try {
      const out = capture();
      await runOnboarding({
        ...base,
        workspaceRoot,
        io: out.io,
        json: true,
        now: () => new Date("2026-06-29T00:00:00.000Z")
      }, "/getstarted use anthropic");

      const stored = pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot)));
      expect(stored).toMatchObject({
        backend: "anthropic",
        model: "claude-opus-5-5"
      });
      expect(stored.setup?.completedAt).toBeUndefined();
      // The pending marker is written to the raw config file (ChatConfig's typed parser only
      // surfaces the fields it knows; the on-disk record is what future launches inspect).
      const raw = readJsonFileSafely(projectChatConfigPath(workspaceRoot)) as {
        setup?: { pendingProvider?: string; completedAt?: string };
      };
      expect(raw.setup?.pendingProvider).toBe("anthropic");
      expect(raw.setup?.completedAt).toBeUndefined();
      const parsed = JSON.parse(out.text().trim()) as { onboarding: { setupCompleted: boolean; pendingProvider?: string } };
      expect(parsed.onboarding.setupCompleted).toBe(false);
      expect(parsed.onboarding.pendingProvider).toBe("anthropic");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  describe("providers the user added", () => {
    const withAdded = (extra: Record<string, string> = {}): { readonly env: NodeJS.ProcessEnv; readonly root: string } => {
      const root = mkdtempSync(path.join(os.tmpdir(), "omega-onboarding-added-"));
      const file = path.join(root, "providers.json");
      writeFileSync(file, JSON.stringify({
        providers: [{ id: "My-Proxy", label: "My proxy", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "MY_PROXY_KEY", defaultModel: "house-large", models: ["house-large", "house-small"] }],
      }));
      return { root, env: { OMEGA_HOME: path.join(root, "home"), OMEGA_PROVIDERS_FILE: file, ...extra } as NodeJS.ProcessEnv };
    };

    it("are listed and counted with the built-in ones", async () => {
      const { env, root } = withAdded({ MY_PROXY_KEY: "test-key" });
      try {
        const step = capture();
        await runOnboarding({ ...base, env, io: step.io, json: false }, "/getstarted 3");
        expect(step.text()).toMatch(/● My proxy\s+house-large\s+· ready/);
        expect(step.text()).toContain(`(1/${CONNECT_VENDORS.length + 2} ready`);
        const login = capture();
        await runOnboarding({ ...base, env, io: login.io, json: false }, "/getstarted login");
        expect(login.text()).toContain("1 provider ready");
        const json = capture();
        await runOnboarding({ ...base, env, io: json.io, json: true }, "/getstarted 3");
        const parsed = JSON.parse(json.text().trim()) as { onboarding: { configuredCount: number; providers: { vendor: string }[] } };
        expect(parsed.onboarding.configuredCount).toBe(1);
        expect(parsed.onboarding.providers.map((provider) => provider.vendor)).toContain("My-Proxy");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("can be chosen by id, and an unknown id names them among the choices", async () => {
      const { env, root } = withAdded({ MY_PROXY_KEY: "test-key" });
      try {
        const persist = vi.fn();
        const chosen = capture();
        await runOnboarding({ ...base, env, io: chosen.io, json: false, persist }, "/getstarted use my-proxy");
        expect(persist).toHaveBeenCalledWith("/repo", "My-Proxy", "house-large");
        expect(chosen.text()).toContain("My proxy set as your provider");
        const unknown = capture();
        await runOnboarding({ ...base, env, io: unknown.io, json: false, persist }, "/getstarted use nope");
        expect(unknown.text()).toContain("My-Proxy");
        expect(persist).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("without a key say which variable to set", async () => {
      const { env, root } = withAdded();
      try {
        const out = capture();
        await runOnboarding({ ...base, env, io: out.io, json: false, persist: vi.fn() }, "/getstarted use my-proxy");
        expect(out.text()).toContain("set MY_PROXY_KEY to your My proxy API key");
        expect(out.text()).not.toContain("omega login");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("'use <provider> <model>' saves that model, not the provider's default", async () => {
    const out = capture();
    const persist = vi.fn();
    await runOnboarding({ ...base, io: out.io, json: false, persist }, "/getstarted use OpenAI gpt-5.6-Terra");
    expect(persist).toHaveBeenCalledWith("/repo", "openai", "gpt-5.6-Terra");
    expect(out.text()).toContain(`This chat stays on ${base.currentModel}.`);
    expect(out.text()).toContain("(model gpt-5.6-Terra)");
  });

  it("'use' with words it cannot place saves nothing and says so", async () => {
    const persist = vi.fn();
    const out = capture();
    await runOnboarding({ ...base, io: out.io, json: false, persist }, "/getstarted use openai gpt-4o and groq");
    expect(out.text()).toContain('nothing was saved: "and groq" is not part of the command');
    expect(out.text()).toContain("/getstarted use <provider> [model]");
    const json = capture();
    await runOnboarding({ ...base, io: json.io, json: true, persist }, "/getstarted use openai gpt-4o and groq");
    expect(JSON.parse(json.text().trim())).toMatchObject({ onboarding: { status: "usage", unexpected: "and groq" } });
    expect(persist).not.toHaveBeenCalled();
  });

  it("rejects an unknown provider without persisting", async () => {
    const out = capture();
    const persist = vi.fn();
    await runOnboarding({ ...base, io: out.io, json: true, persist }, "/getstarted use notavendor");
    expect(persist).not.toHaveBeenCalled();
    expect(out.text()).toContain("unknown-provider");
  });

  it("rejects echo as an onboarding completion provider", async () => {
    const out = capture();
    const persist = vi.fn();
    await runOnboarding({ ...base, io: out.io, json: true, persist }, "/getstarted use echo");
    expect(persist).not.toHaveBeenCalled();
    const parsed = JSON.parse(out.text().trim()) as { onboarding: { status: string; requested: string } };
    expect(parsed.onboarding).toMatchObject({
      status: "unknown-provider",
      requested: "echo"
    });
  });

  it("connect step is honest and plain: models, MCP tools, and messaging-via-MCP with the native caveat", () => {
    const out = capture();
    runOnboarding({ ...base, io: out.io, json: false }, "/getstarted 4");
    expect(out.text()).toContain("AI models");
    expect(out.text()).toContain("MCP tools");
    // Messaging apps with a catalog recipe ride MCP bridges (read/send), the same list the TUI wizard
    // shows; native hosted chat is `omega gateway`. The next test pins which apps may be named.
    expect(out.text()).toMatch(/omega gateway connect/i);
    expect(out.text()).toMatch(/read\/send via MCP/i);
    expect(out.text()).toMatch(/Native hosted chat is live for Telegram, Slack & WhatsApp/i);
    // The old contradiction ("aren't supported yet") is gone.
    expect(out.text()).not.toMatch(/aren't supported yet/i);
    // No engineering excuses in onboarding copy.
    expect(out.text()).not.toContain("hosted gateway");
    expect(out.text()).not.toContain("OAuth/webhooks");
  });

  it("connect step names only apps the connector catalog has a recipe for (never a withdrawn one)", () => {
    const out = capture();
    runOnboarding({ ...base, io: out.io, json: false }, "/getstarted 4");
    const text = out.text();
    const messagingLine = text.split("\n").find((line) => line.includes("More messaging")) ?? "";
    const toolsLine = text.split("\n").find((line) => line.includes("MCP tools")) ?? "";
    // Every messaging recipe is named, and the pointer is a command that exists in line mode, not /connect.
    for (const entry of CONNECTOR_CATALOG.filter((recipe) => recipe.category === "messaging")) {
      expect(messagingLine).toContain(entry.label);
    }
    expect(messagingLine).toMatch(/read\/send via MCP: \/mcp\b/);
    expect(text).not.toMatch(/via MCP: \/connect/);
    // The tools examples are catalog labels too.
    for (const label of connectorExampleLabels(["productivity", "dev"], 3)) expect(toolsLine).toContain(label);
    // A withdrawn recipe's app (community packages: Discord, iMessage, Gmail, ...) is never offered as an MCP connector.
    for (const withdrawn of WITHDRAWN_CONNECTORS) {
      expect(messagingLine).not.toContain(withdrawn.label);
      expect(toolsLine).not.toContain(withdrawn.label);
    }
    expect(text).toContain("omega mcp add <id> <command>");
  });

  it("joins example labels for onboarding copy, and reads none for a category the catalog lacks", () => {
    expect(joinExampleLabels([])).toBe("");
    expect(joinExampleLabels(["LINE"])).toBe("LINE");
    expect(joinExampleLabels(["LINE", "DingTalk"])).toBe("LINE & DingTalk");
    expect(joinExampleLabels(["A", "B", "C"])).toBe("A, B & C");
    const catalog = CONNECTOR_CATALOG.filter((recipe) => recipe.category !== "messaging");
    expect(connectorExampleLabels(["messaging"], Number.POSITIVE_INFINITY, catalog)).toEqual([]);
    expect(connectorExampleLabels(["dev"], 2)).toEqual(CONNECTOR_CATALOG.filter((recipe) => recipe.category === "dev").slice(0, 2).map((recipe) => recipe.label));
  });

  it("'/getstarted next' advances from the last rendered step without retyping numbers", async () => {
    const out = capture();
    const input = { ...base, io: out.io, json: false };
    await runOnboarding(input, "/getstarted 3");
    await runOnboarding(input, "/getstarted next");
    expect(out.text()).toContain("setup 4/6");
    expect(out.text()).toContain("Connect tools");
  });

  it("the ready step never claims 'you're set' while no provider is configured", async () => {
    const out = capture();
    await runOnboarding({ ...base, io: out.io, json: false }, "/getstarted 6");
    expect(out.text()).not.toContain("You're set.");
    expect(out.text()).toContain("no AI model is connected yet");
  });

  it("skip exits without persisting", async () => {
    const out = capture();
    const persist = vi.fn();
    await runOnboarding({ ...base, io: out.io, json: false, persist }, "/getstarted skip");
    expect(out.text()).toContain("setup skipped");
    expect(persist).not.toHaveBeenCalled();
  });

  it("reports an active mid-flight step so a bare Enter can advance the wizard", async () => {
    const out = capture();
    const input = { ...base, io: out.io, json: false };

    // No wizard started yet — a bare Enter must do nothing.
    expect(onboardingWizardActiveStep(input)).toBeUndefined();

    await runOnboarding(input, "/getstarted");
    expect(onboardingWizardActiveStep(input)).toBe("welcome");

    // The loop dispatches "/getstarted next" for a bare Enter; the wizard advances.
    await runOnboarding(input, "/getstarted next");
    expect(onboardingWizardActiveStep(input)).toBe("login");
    expect(out.text()).toContain("Sign in");
    await runOnboarding(input, "/getstarted next");
    expect(onboardingWizardActiveStep(input)).toBe("model");
    expect(out.text()).toContain("Pick your AI");

    // The final "done" step ends the wizard — Enter goes back to doing nothing.
    await runOnboarding(input, "/getstarted 6");
    expect(onboardingWizardActiveStep(input)).toBeUndefined();
  });

  it("skip ends the wizard so a later bare Enter does not resume stepping", async () => {
    const out = capture();
    const input = { ...base, io: out.io, json: false };
    await runOnboarding(input, "/getstarted 3");
    expect(onboardingWizardActiveStep(input)).toBe("model");
    await runOnboarding(input, "/getstarted skip");
    expect(onboardingWizardActiveStep(input)).toBeUndefined();
  });
});

function onboardingWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "onboarding setup integration work",
      signalCount: 3,
      signals: ["setup", "provider", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-onboarding",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /getstarted --json before claiming setup readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

describe("the house model in provider detection", () => {
  const SA = JSON.stringify({
    client_email: "omega@proj.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n",
    project_id: "proj"
  });

  it("is NOT configured when no service-account credential is present", () => {
    const house = houseProviderStatus({} as NodeJS.ProcessEnv);
    expect(house.vendor).toBe("vertex");
    expect(house.configured).toBe(false);
    expect(house.credential).toBe("service-account");
    expect(house.apiKeyEnv).toBe("GOOGLE_APPLICATION_CREDENTIALS");
    expect(house.defaultModel).toBe("gemini-3.5-flash");
  });

  it("reads inline service-account JSON from GOOGLE_APPLICATION_CREDENTIALS", () => {
    const house = houseProviderStatus({ GOOGLE_APPLICATION_CREDENTIALS: SA } as NodeJS.ProcessEnv);
    expect(house.configured).toBe(true);
    expect(house.via).toBe("env");
  });

  it("detects the OMEGA_VERTEX_CREDS file and follows the backend's account precedence", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-onboarding-vertex-"));
    try {
      const file = path.join(dir, "fake-sa.json");
      writeFileSync(file, SA);
      expect(houseProviderStatus({ OMEGA_VERTEX_CREDS: file }).configured).toBe(true);
      expect(houseProviderStatus({ OMEGA_VERTEX_CREDS: file, OMEGA_VERTEX_SA: "/no/such/sa.json" }).configured).toBe(true);
      expect(houseProviderStatus({ OMEGA_VERTEX_CREDS: " \t ", OMEGA_VERTEX_SA: file }).configured).toBe(true);
      expect(houseProviderStatus({ OMEGA_VERTEX_CREDS: "/no/such/creds.json", OMEGA_VERTEX_SA: file }).configured).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers OMEGA_VERTEX_SA, matching chat/vertex-backend.ts's own precedence", () => {
    const house = houseProviderStatus({
      OMEGA_VERTEX_SA: SA,
      GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent/does-not-exist.json"
    } as NodeJS.ProcessEnv);
    expect(house.configured).toBe(true);
  });

  it("a credential that is not a service-account key does NOT read as configured", () => {
    // A bare API key in GOOGLE_APPLICATION_CREDENTIALS (or a JSON blob with no client_email) must not
    // make the picker claim the house model is ready — the whole point of the field is the key file.
    expect(houseProviderStatus({ GOOGLE_APPLICATION_CREDENTIALS: "sk-not-a-key-file" } as NodeJS.ProcessEnv).configured).toBe(false);
    expect(houseProviderStatus({ GOOGLE_APPLICATION_CREDENTIALS: '{"project_id":"p"}' } as NodeJS.ProcessEnv).configured).toBe(false);
  });

  it("does not touch the filesystem when neither credential variable is set", async () => {
    // `detectProviders` runs on every model-option refresh in the TUI (`detectAllProviderOptions`), not
    // only at startup, so the common "nothing configured" case must short-circuit before the resolver —
    // which stats and reads a file — is ever called.
    const calls: string[] = [];
    vi.resetModules();
    vi.doMock("../connect/vertex-service-account.js", () => ({
      resolveVertexServiceAccount: (raw: string) => {
        calls.push(raw);
        return { ok: false, reason: "stub" };
      }
    }));
    const mod = await import("./onboarding-wizard.js");
    mod.houseProviderStatus({} as NodeJS.ProcessEnv);
    expect(calls).toEqual([]);
    mod.houseProviderStatus({ GOOGLE_APPLICATION_CREDENTIALS: "/some/path.json" } as NodeJS.ProcessEnv);
    expect(calls).toEqual(["/some/path.json"]);
    vi.doUnmock("../connect/vertex-service-account.js");
    vi.resetModules();
  });
});

describe("/getstarted reaches the house model", () => {
  const KEYLESS = { OMEGA_HOME: path.join(os.tmpdir(), "omega-onboarding-house-none") } as NodeJS.ProcessEnv;

  it("the model step renders the house model as its own leading row, not inside a tier", () => {
    const out = capture();
    runOnboarding({ workspaceRoot: "/repo", currentModel: "echo", env: KEYLESS, io: out.io, json: false }, "/getstarted 3");
    const text = out.text();
    expect(text).toContain("House model (Google service account — no API key)");
    expect(text).toContain("needs a service-account key — /getstarted use vertex");
    // It must NOT be filed under a tier label that is wrong for a service-account backend.
    const houseLine = text.split("\n").find((l) => l.includes("Vertex"))!;
    expect(text.indexOf(houseLine)).toBeLessThan(text.indexOf("OpenAI-compatible"));
  });

  it("`/getstarted use vertex` is accepted and persists the house backend + model", async () => {
    const persisted: { backend: string; model: string }[] = [];
    const out = capture();
    await runOnboarding({
      workspaceRoot: "/repo",
      currentModel: "echo",
      env: KEYLESS,
      io: out.io,
      json: true,
      persist: (_root, backend, model) => { persisted.push({ backend, model }); }
    }, "/getstarted use vertex");
    const parsed = JSON.parse(out.text().trim()) as { onboarding: { status: string; backend: string; model: string } };
    expect(parsed.onboarding.status).toBe("provider-set");
    expect(parsed.onboarding.backend).toBe("vertex");
    expect(parsed.onboarding.model).toBe("gemini-3.5-flash");
    expect(persisted).toEqual([{ backend: "vertex", model: "gemini-3.5-flash" }]);
  });

  it("its catalog aliases work too — `--backend vertex-ai` and `use vertex-ai` must agree", async () => {
    const out = capture();
    await runOnboarding({
      workspaceRoot: "/repo", currentModel: "echo", env: KEYLESS, io: out.io, json: true, persist: () => undefined
    }, "/getstarted use vertex-ai");
    const parsed = JSON.parse(out.text().trim()) as { onboarding: { status: string; backend: string } };
    expect(parsed.onboarding.status).toBe("provider-set");
    expect(parsed.onboarding.backend).toBe("vertex");
  });

  it("the uncredentialed house choice asks for a key FILE, never `omega login --api-key`", async () => {
    const out = capture();
    await runOnboarding({
      workspaceRoot: "/repo", currentModel: "echo", env: KEYLESS, io: out.io, json: false, persist: () => undefined
    }, "/getstarted use vertex");
    const text = out.text();
    expect(text).toContain("point Omega at a Google service-account key file");
    expect(text).toContain("GOOGLE_APPLICATION_CREDENTIALS=/absolute/path/to/service-account.json");
    expect(text).not.toContain("--api-key");
  });

  it("an unknown provider now offers vertex among the valid choices", async () => {
    const out = capture();
    await runOnboarding({ workspaceRoot: "/repo", currentModel: "echo", env: KEYLESS, io: out.io, json: true }, "/getstarted use nope");
    const parsed = JSON.parse(out.text().trim()) as { onboarding: { status: string; valid: string[] } };
    expect(parsed.onboarding.status).toBe("unknown-provider");
    expect(parsed.onboarding.valid[0]).toBe("vertex");
  });

  it("an api-key vendor keeps its api-key copy (the house branch is not a blanket change)", async () => {
    const out = capture();
    await runOnboarding({
      workspaceRoot: "/repo", currentModel: "echo", env: KEYLESS, io: out.io, json: false, persist: () => undefined
    }, "/getstarted use anthropic");
    expect(out.text()).toContain("omega login anthropic --api-key");
  });
});

/**
 * TUI-B06 (audit FR-05, run s47-envkey-ask-80): Esc on setup with OPENAI_API_KEY set said "OpenAI is ready."
 * while nothing was bound, and the first reply said no model was connected. The recap now says which.
 */
describe("setupRecapModelLine (FR-05)", () => {
  const openaiEnv = { vendor: "openai", label: "OpenAI", configured: true, via: "env" as const };
  const groqEnv = { vendor: "groq", label: "Groq", configured: true, via: "env" as const };
  const togetherNone = { vendor: "together", label: "Together AI", configured: false, via: "none" as const };

  it("nothing bound and a key in the environment: found, not in use, and the command that uses it", () => {
    expect(setupRecapModelLine([togetherNone, groqEnv, openaiEnv], { keylessFallback: true }))
      .toBe("OpenAI key found (OPENAI_API_KEY), not in use — /model openai to use it.");
  });

  it("a saved credential and a running local server are named the same way", () => {
    expect(setupRecapModelLine([{ ...groqEnv, via: "connect" }], { keylessFallback: true }))
      .toBe("Groq credential found (saved in Omega), not in use — /model groq to use it.");
    expect(setupRecapModelLine([{ vendor: "ollama", label: "Ollama (local)", configured: true, via: "local" }], { keylessFallback: true }))
      .toBe("Ollama (local) is running, not in use — /model ollama to use it.");
  });

  it("a bound model is ready, and nothing configured asks for a login", () => {
    expect(setupRecapModelLine([groqEnv, openaiEnv], { vendor: "openai", keylessFallback: false })).toBe("OpenAI is ready.");
    expect(setupRecapModelLine([togetherNone], { keylessFallback: true }))
      .toBe("no AI model connected yet — /login connects one (about a minute).");
  });
});
