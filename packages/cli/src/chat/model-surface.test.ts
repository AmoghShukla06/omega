import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createModelSlashCommands,
  defaultChatModelCatalog,
  type ChatModelCatalogEntry
} from "./model-surface.js";
import type { AutoModelPerformance } from "./auto-model-selector.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function modelCommands(input: {
  readonly json?: boolean;
  readonly switchable?: boolean;
  readonly backend?: string;
  readonly catalog?: readonly ChatModelCatalogEntry[];
  readonly workflowReceipt?: ChatWorkflowTurnReceipt;
  readonly initialAutoModel?: boolean;
  readonly autoPerformance?: readonly AutoModelPerformance[];
} = {}) {
  const out = capture();
  let currentModel = "fixture-capture";
  let currentProvider = "fixture-capture";
  let autoMode = input.initialAutoModel ?? false;
  const switchCalls: string[] = [];
  const commands = createModelSlashCommands({
    io: { stdout: out.stdout },
    json: input.json ?? false,
    getModel: () => currentModel,
    getProviderId: () => currentProvider,
    getBackend: () => input.backend ?? "echo",
    isSwitchable: () => input.switchable ?? false,
    autoModel: {
      get: () => autoMode,
      set: (next) => { autoMode = next; },
      ...(input.autoPerformance !== undefined ? { getPerformance: () => input.autoPerformance! } : {})
    },
    switchModel: async (target) => {
      switchCalls.push(target);
      currentModel = target;
      currentProvider = target;
      return { ok: true, model: target, providerId: target };
    },
    ...(input.catalog !== undefined ? { catalog: input.catalog } : {}),
    ...(input.workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => input.workflowReceipt } : {})
  });
  return { commands, out, switchCalls, isAutoMode: () => autoMode };
}

describe("model chat surface", () => {
  it("keeps /model --json as a current-model receipt", async () => {
    const { commands, out, switchCalls } = modelCommands({ switchable: true });
    await commands.model.run("/model --json", undefined as never);

    expect(switchCalls).toEqual([]);
    const modelLine = out.text().split("\n").find((line) => line.startsWith("{\"model\":"));
    expect(modelLine).toBeDefined();
    expect(JSON.parse(modelLine!) as unknown).toEqual({
      model: expect.objectContaining({
        protocol: "omega-chat-model/v0",
        status: "current",
        current: {
          model: "fixture-capture",
          // QA #15: the runtime provider id equals the model string here, so the receipt surfaces
          // the backend id as the provider identity (raw id kept in providerId).
          provider: "echo",
          providerId: "fixture-capture",
          backend: "echo",
          switchable: true
        },
        picker: {
          title: "Model picker",
          currentLabel: "fixture-capture via echo",
          switchable: true,
          switchHint: "/model <name>",
          authHint: "/login --json shows credential setup without printing secrets"
        }
      })
    });
  });

  it("treats /backend as a real model/backend receipt, not a silent no-op", async () => {
    const { commands, out, switchCalls } = modelCommands({
      backend: "anthropic",
      switchable: true,
      catalog: [
        {
          backend: "anthropic",
          label: "Anthropic",
          defaultModel: "claude-sonnet-test",
          kind: "anthropic",
          aliases: ["claude"]
        }
      ]
    });
    await commands.model.run("/backend --json", undefined as never);

    expect(switchCalls).toEqual([]);
    const modelLine = out.text().split("\n").find((line) => line.startsWith("{\"model\":"));
    expect(modelLine).toBeDefined();
    expect(JSON.parse(modelLine!) as unknown).toEqual({
      model: expect.objectContaining({
        protocol: "omega-chat-model/v0",
        status: "current",
        current: expect.objectContaining({ backend: "anthropic" }),
        catalog: [
          expect.objectContaining({ backend: "anthropic", current: true })
        ]
      })
    });

    await commands.model.run("/backend claude-next", undefined as never);
    expect(switchCalls).toEqual(["claude-next"]);
  });

  it("renders /backend without a target as the catalog picker, not a silent no-op", async () => {
    const { commands, out, switchCalls } = modelCommands({
      backend: "anthropic",
      switchable: true,
      catalog: [
        {
          backend: "anthropic",
          label: "Anthropic",
          defaultModel: "claude-sonnet-test",
          kind: "anthropic",
          aliases: ["claude"]
        }
      ]
    });
    await commands.model.run("/backend", undefined as never);

    expect(switchCalls).toEqual([]);
    expect(out.text()).toContain("model picker:");
    expect(out.text()).toContain("providers:");
    expect(out.text()).toContain("* anthropic");
    expect(out.text()).toContain("claude-sonnet-test");
  });

  it("keeps /models --json as a current-model receipt", async () => {
    const { commands, out } = modelCommands({
      backend: "anthropic",
      catalog: [
        {
          backend: "anthropic",
          label: "Anthropic",
          defaultModel: "claude-sonnet-test",
          modelEnv: "OMEGA_ANTHROPIC_MODEL",
          apiKeyEnv: "ANTHROPIC_API_KEY",
          kind: "anthropic",
          aliases: ["claude"]
        },
        {
          backend: "openai",
          label: "OpenAI",
          defaultModel: "gpt-test",
          modelEnv: "OMEGA_OPENAI_MODEL",
          apiKeyEnv: "OPENAI_API_KEY",
          kind: "openai-responses",
          aliases: []
        }
      ]
    });
    await commands.models.run("/models --json", undefined as never);

    const modelLine = out.text().split("\n").find((line) => line.startsWith("{\"model\":"));
    expect(modelLine).toBeDefined();
    expect(JSON.parse(modelLine!) as unknown).toEqual({
      model: expect.objectContaining({
        protocol: "omega-chat-model/v0",
        status: "current",
        current: {
          model: "fixture-capture",
          provider: "anthropic",
          providerId: "fixture-capture",
          backend: "anthropic",
          switchable: false
        },
        catalog: [
          expect.objectContaining({
            backend: "anthropic",
            current: true,
            marker: "*",
            credentialStatus: "requires-login",
            availability: "current",
            action: "/model <name>",
            defaultModel: "claude-sonnet-test",
            loginCommand: "/login anthropic",
            startCommand: "omega chat --backend anthropic",
            switchCommand: "omega chat --backend anthropic --model <model>"
          }),
          expect.objectContaining({
            backend: "openai",
            current: false,
            marker: " ",
            credentialStatus: "requires-login",
            availability: "needs-auth",
            action: "/login openai",
            defaultModel: "gpt-test"
          })
        ]
      })
    });
  });

  it("renders the /models catalog in human output", async () => {
    const { commands, out } = modelCommands({
      backend: "claude",
      catalog: [
        {
          backend: "anthropic",
          label: "Anthropic",
          defaultModel: "claude-sonnet-test",
          modelEnv: "OMEGA_ANTHROPIC_MODEL",
          apiKeyEnv: "ANTHROPIC_API_KEY",
          kind: "anthropic",
          aliases: ["claude"]
        }
      ]
    });
    await commands.models.run("/models", undefined as never);

    expect(out.text()).toContain("model picker:");
    expect(out.text()).toContain("current   : fixture-capture via claude");
    expect(out.text()).toContain("auth      : /login --json shows credential setup without printing secrets");
    expect(out.text()).toContain("providers:");
    expect(out.text()).toContain("* anthropic");
    expect(out.text()).toContain("claude-sonnet-test");
    expect(out.text()).toContain("auth: /login anthropic");
    expect(out.text()).toContain("switch: omega chat --backend anthropic --model <model>");
    expect(out.text()).toContain("aliases=claude");
  });

  it("default model catalog exposes Connect backends without secrets", () => {
    const catalog = defaultChatModelCatalog();
    expect(catalog.some((entry) => entry.backend === "echo" && entry.credential === "none")).toBe(true);
    expect(catalog.some((entry) => entry.backend === "gateway" && entry.modelEnv === "OMEGA_MODEL")).toBe(true);
    expect(catalog.some((entry) => entry.backend === "anthropic" && entry.apiKeyEnv === "ANTHROPIC_API_KEY")).toBe(true);
    expect(catalog.some((entry) => entry.backend === "openai" && entry.modelEnv === "OMEGA_OPENAI_MODEL")).toBe(true);
    expect(catalog.some((entry) => entry.backend === "google" && entry.apiKeyEnv === "GEMINI_API_KEY")).toBe(true);
    expect(catalog.every((entry) => !("apiKey" in entry))).toBe(true);
  });

  it("rejects invalid /models args without emitting a model receipt", async () => {
    const { commands, out } = modelCommands();
    await commands.models.run("/models foo --json", undefined as never);

    const text = out.text();
    expect(text).not.toContain("omega-chat-model/v0");
    const errorLine = text.split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/models foo --json",
        token: "/models",
        reason: "invalid-arguments",
        args: "foo --json"
      })
    });
  });

  it("accepts /model --json before the target", async () => {
    const { commands, out, switchCalls } = modelCommands({ switchable: true });
    await commands.model.run("/model --json claude-test-model", undefined as never);

    expect(switchCalls).toEqual(["claude-test-model"]);
    const modelLine = out.text().split("\n").find((line) => line.startsWith("{\"model\":"));
    expect(modelLine).toBeDefined();
    expect(JSON.parse(modelLine!) as unknown).toEqual({
      model: expect.objectContaining({
        protocol: "omega-chat-model/v0",
        status: "switched",
        requested: { model: "claude-test-model" },
        result: { model: "claude-test-model", provider: "echo", providerId: "claude-test-model" }
      })
    });
  });

  it("leaves /model target JSON switching behavior intact", async () => {
    const { commands, out, switchCalls } = modelCommands({ switchable: true });
    await commands.model.run("/model claude-test-model --json", undefined as never);

    expect(switchCalls).toEqual(["claude-test-model"]);
    const modelLine = out.text().split("\n").find((line) => line.startsWith("{\"model\":"));
    expect(modelLine).toBeDefined();
    expect(JSON.parse(modelLine!) as unknown).toEqual({
      model: expect.objectContaining({
        protocol: "omega-chat-model/v0",
        status: "switched",
        requested: { model: "claude-test-model" },
        result: { model: "claude-test-model", provider: "echo", providerId: "claude-test-model" }
      })
    });
  });

  it("keeps a distinct provider id on the receipt (no backend substitution)", async () => {
    const out = capture();
    const commands = createModelSlashCommands({
      io: { stdout: out.stdout },
      json: false,
      getModel: () => "gemini-3.5-flash",
      getProviderId: () => "vertex-gemini",
      getBackend: () => "custom",
      isSwitchable: () => false,
      switchModel: async () => ({ ok: false, reason: "not switchable" })
    });

    await commands.model.run("/model --json", undefined as never);

    const modelLine = out.text().split("\n").find((line) => line.startsWith("{\"model\":"));
    expect(JSON.parse(modelLine!) as unknown).toEqual({
      model: expect.objectContaining({
        current: expect.objectContaining({
          model: "gemini-3.5-flash",
          provider: "vertex-gemini",
          providerId: "vertex-gemini",
          backend: "custom"
        })
      })
    });
  });

  it("shows the backend id as provider when a custom provider registers under the model string (QA #15)", async () => {
    const out = capture();
    const commands = createModelSlashCommands({
      io: { stdout: out.stdout },
      json: false,
      getModel: () => "gemini-3.5-flash",
      getProviderId: () => "gemini-3.5-flash",
      getBackend: () => "custom",
      isSwitchable: () => false,
      switchModel: async () => ({ ok: false, reason: "not switchable" })
    });

    await commands.model.run("/model", undefined as never);

    expect(out.text()).toContain("current   : gemini-3.5-flash");
    expect(out.text()).toContain("provider  : custom"); // not a duplicate of the model string
  });

  it("threads workflow cockpit evidence through model JSON and human receipts", async () => {
    const json = modelCommands({ switchable: true, workflowReceipt: modelWorkflowReceipt() });

    await json.commands.models.run("/models --json", undefined as never);

    const modelLine = json.out.text().split("\n").find((line) => line.startsWith("{\"model\":"));
    expect(modelLine).toBeDefined();
    expect(JSON.parse(modelLine!) as unknown).toEqual({
      model: expect.objectContaining({
        protocol: "omega-chat-model/v0",
        status: "current",
        workflow: expect.objectContaining({
          summary: "needs setup: next action Inspect /models --json before claiming model readiness.",
          blocker: "needs setup: next action Inspect /models --json before claiming model readiness.",
          last: expect.objectContaining({ available: true }),
          inspect: "/route last --json",
          control: "/route elastic|auto|direct|organism|society"
        })
      })
    });

    const human = modelCommands({ switchable: true, workflowReceipt: modelWorkflowReceipt() });
    await human.commands.model.run("/model claude-test-model", undefined as never);

    expect(human.out.text()).toContain("status    : switched");
    expect(human.out.text()).toContain("workflow  : needs setup: next action Inspect /models --json before claiming model readiness.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("leaves /model target JSON not-switchable behavior intact", async () => {
    const { commands, out, switchCalls } = modelCommands({ switchable: false });
    await commands.model.run("/model claude-opus-4-8 --json", undefined as never);

    expect(switchCalls).toEqual([]);
    const modelLine = out.text().split("\n").find((line) => line.startsWith("{\"model\":"));
    expect(modelLine).toBeDefined();
    expect(JSON.parse(modelLine!) as unknown).toEqual({
      model: expect.objectContaining({
        protocol: "omega-chat-model/v0",
        status: "not-switchable",
        requested: { model: "claude-opus-4-8" },
        reason: "This chat process was not started with a Connect backend."
      })
    });
  });

  it("rejects extra /model args after --json without switching", async () => {
    const { commands, out, switchCalls } = modelCommands({ switchable: true });
    await commands.model.run("/model claude-test-model --json extra", undefined as never);

    expect(switchCalls).toEqual([]);
    const text = out.text();
    expect(text).not.toContain("omega-chat-model/v0");
    const errorLine = text.split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/model claude-test-model --json extra",
        token: "/model",
        reason: "invalid-arguments",
        args: "claude-test-model --json extra"
      })
    });
  });

  it("rejects extra /model args before --json without switching", async () => {
    const { commands, out, switchCalls } = modelCommands({ switchable: true });
    await commands.model.run("/model claude-test-model extra --json", undefined as never);

    expect(switchCalls).toEqual([]);
    const text = out.text();
    expect(text).not.toContain("omega-chat-model/v0");
    const errorLine = text.split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/model claude-test-model extra --json",
        token: "/model",
        reason: "invalid-arguments",
        args: "claude-test-model extra --json"
      })
    });
  });

  it("supports opt-in /model auto on, status, off and disables auto on explicit model switch", async () => {
    const { commands, out, isAutoMode } = modelCommands({ switchable: true });
    expect(isAutoMode()).toBe(false);

    await commands.model.run("/model auto --json", undefined as never);
    expect(isAutoMode()).toBe(true);
    await commands.model.run("/model auto status --json", undefined as never);
    await commands.model.run("/model claude-sonnet-4-6 --json", undefined as never);
    expect(isAutoMode()).toBe(false);
    await commands.model.run("/model auto off --json", undefined as never);
    expect(isAutoMode()).toBe(false);

    const lines = out.text().trim().split("\n").map((line) => JSON.parse(line) as { model: { autoMode?: boolean; reason?: string; status: string } });
    expect(lines[0]!.model.autoMode).toBe(true);
    expect(lines[1]!.model.autoMode).toBe(true);
    expect(lines[2]!.model.autoMode).toBe(false);
    expect(lines[3]!.model.autoMode).toBe(false);
  });
});

function modelWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "model/provider integration work",
      signalCount: 3,
      signals: ["model", "provider", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-model",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /models --json before claiming model readiness."]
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

describe("/model auto performance view", () => {
  it("includes recent success, verification, and retry rates in /model status", async () => {
    const performance: readonly AutoModelPerformance[] = [{
      vendor: "anthropic",
      model: "claude-sonnet-4-6",
      turns: 4,
      successes: 2,
      failedVerifications: 1,
      toolErrorLoops: 0,
      userCorrections: 1,
      failures: 0,
      retries: 2,
      successRate: 50,
      failedVerifyRate: 25,
      retryRate: 50,
    }];
    const { commands, out } = modelCommands({ initialAutoModel: true, autoPerformance: performance });
    await commands.model.run("/model auto status", undefined as never);

    expect(out.text()).toContain("auto outcomes:");
    expect(out.text()).toContain("claude-sonnet-4-6 (anthropic) · 4 turns · success 50% · failed-verify 25% · retry 50%");
  });
});

describe("/model refresh and /models refresh (line mode)", () => {
  // OMEGA_OFFLINE=1 keeps these hermetic: the refresh answers without any request.
  function refreshCommands(json = false) {
    const out = capture();
    const switchCalls: string[] = [];
    const home = mkdtempSync(path.join(tmpdir(), "model-refresh-slash-"));
    const commands = createModelSlashCommands({
      io: { stdout: out.stdout, env: { OMEGA_OFFLINE: "1", OMEGA_HOME: home } },
      json,
      getModel: () => "fixture-capture",
      getProviderId: () => "fixture-capture",
      getBackend: () => "echo",
      isSwitchable: () => true,
      switchModel: async (target) => {
        switchCalls.push(target);
        return { ok: true, model: target, providerId: target };
      }
    });
    return { commands, out, switchCalls };
  }

  it("/model refresh refreshes the list instead of switching to a model named refresh", async () => {
    const { commands, out, switchCalls } = refreshCommands();
    await commands.model.run("/model refresh", undefined as never);
    expect(switchCalls).toEqual([]);
    expect(out.text()).toMatch(/^model list not refreshed: offline mode/u);
  });

  it("/models refresh is accepted (it used to be an invalid argument) and --json prints the result", async () => {
    const { commands, out } = refreshCommands();
    await commands.models.run("/models refresh --json", undefined as never);
    expect(JSON.parse(out.text())).toMatchObject({ status: "offline", addedCount: 0, sources: [] });
  });

  it("any other argument keeps its old meaning", async () => {
    const { commands, switchCalls } = refreshCommands();
    await commands.model.run("/model gpt-live-a", undefined as never);
    expect(switchCalls).toEqual(["gpt-live-a"]);
  });
});
