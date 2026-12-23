import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatConfig } from "./config.js";
import { buildChatM1ComponentReleaseManifest } from "./component-release.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  inspectSetupStoredCredentials,
  type ChatSetupStoredCredentialSnapshot
} from "./setup-credentials.js";
import { buildChatSetupRequiredGuidance, createSetupSlashCommand } from "./setup-surface.js";
import { createControlPromptSerializer, createWithControlPrompt } from "./terminal-io.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  CHAT_SETUP_COMMAND_REFERENCE,
  CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE
} from "./setup-wizard.js";

const EXPECTED_SETUP_SCRIPT_SEQUENCE = [
  "/setup next --json",
  "/setup bootstrap --write --yes --json",
  "/setup plan --answers .omega/setup.answers.json --json",
  "/setup apply --answers .omega/setup.answers.json --yes --json",
  "/setup check --json",
  "/setup verify --json",
  "/setup smoke --json",
  "/copy-context --json",
  "/readiness --json",
  "/workflow m1 --json",
  "/acceptance --json",
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  ...CHAT_MANUAL_HANDOFF_COMMANDS.slice(1)
] as const;
const EXPECTED_FIRST_RUN_PATH_SEQUENCE = [
  "/setup next --json",
  "/setup bootstrap --write --yes --json",
  "/setup plan --answers .omega/setup.answers.json --json",
  "/setup apply --answers .omega/setup.answers.json --yes --json",
  "/setup check --json",
  "/setup verify --json",
  "/setup smoke --json",
  "/copy-context --json",
  "/readiness --json",
  "/workflow m1 --json",
  "/acceptance --json",
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  ...CHAT_MANUAL_HANDOFF_COMMANDS.slice(1)
] as const;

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

function createHarness(options: {
  readonly json?: boolean;
  readonly config?: ChatConfig;
  readonly cfgArgs?: readonly string[];
  readonly model?: string;
  readonly workspaceRoot?: string;
  readonly resolveStoredCredentials?: () => Promise<ChatSetupStoredCredentialSnapshot>;
  readonly controlLines?: readonly string[];
  readonly workflowReceipt?: ChatWorkflowTurnReceipt;
} = {}) {
  const out = capture();
  let modelCalls = 0;
  const controlLines = [...(options.controlLines ?? [])];
  const provider: ModelProvider = {
    id: "fixture-provider",
    supports: ["text"],
    async generate() {
      modelCalls += 1;
      throw new Error("setup command must not call the model provider unless live smoke is explicit");
    }
  };
  const command = createSetupSlashCommand({
    io: { stdout: out.stdout },
    withControlPrompt: createWithControlPrompt(createControlPromptSerializer(), async (render) => {
      render();
      const line = controlLines.shift();
      if (line === undefined) throw new Error("unexpected setup wizard question");
      return line;
    }),
    json: options.json ?? false,
    cfgArgs: [...(options.cfgArgs ?? [])],
    workspaceRoot: options.workspaceRoot ?? "/workspace",
    projectId: "test-project",
    config: options.config ?? {},
    provider,
    getModel: () => options.model ?? "echo",
    maxRetries: 2,
    isPlain: () => false,
    learningEnabled: true,
    preactionDeny: false,
    tokenBudget: undefined,
    costBudgetUsd: undefined,
    hasMcpServers: false,
    mcpNotes: [],
    mcpToolCount: 0,
    ...(options.resolveStoredCredentials !== undefined ? { resolveStoredCredentials: options.resolveStoredCredentials } : {}),
    sandboxReadFile: async () => {
      throw new Error("protected path denied by anti-leak policy");
    },
    ...(options.workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => options.workflowReceipt } : {})
  });
  return {
    out,
    command,
    modelCalls: () => modelCalls,
    run: (line: string) => Promise.resolve(command.run(line, undefined as never))
  };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("setup chat surface", () => {
  it("exposes real local modules in setup and release component receipts", async () => {
    const h = createHarness();

    await h.run("/onboarding --json");

    const parsed = JSON.parse(h.out.text()) as {
      setupNext: {
        componentReceipts: Record<string, { localModules: readonly string[]; delivery: string; safety: { liveNetwork: boolean; modelTurn: boolean } }>;
      };
    };
    const memoryReceipt = parsed.setupNext.componentReceipts.memory;
    expect(memoryReceipt).toBeDefined();
    expect(memoryReceipt!.localModules).toEqual(expect.arrayContaining([
      "packages/cli/src/chat/memory-transparency-surface.ts"
    ]));
    expect(parsed.setupNext.componentReceipts.realtime).toMatchObject({
      delivery: "receipt-only-until-explicit-live",
      localModules: expect.arrayContaining([
        "packages/cli/src/chat/realtime-surface.ts",
        "packages/cli/src/chat/notifications-surface.ts"
      ]),
      safety: { liveNetwork: false, modelTurn: false }
    });

    const manifest = buildChatM1ComponentReleaseManifest([
      {
        id: "setup-onboarding",
        label: "Setup and onboarding",
        status: "ready",
        wired: true,
        inspectionCommands: ["/onboarding --json"],
        workflowCommands: ["/setup wizard"]
      }
    ]);
    expect(manifest.components[0]).toMatchObject({
      id: "setup-onboarding",
      localModules: expect.arrayContaining([
        "packages/cli/src/chat/setup-surface.ts",
        "packages/cli/src/chat/setup-wizard.ts",
        "packages/cli/src/chat/terminal-setup-surface.ts"
      ])
    });
  });

  it("leads human /setup and /onboarding output with the /getstarted pointer, never the JSON receipts", async () => {
    const setup = createHarness();
    await setup.run("/setup");
    const setupFirstLine = setup.out.text().split("\n").find((line) => line.trim().length > 0);
    expect(setupFirstLine).toContain("New here? /getstarted walks you through setup step by step.");

    const onboarding = createHarness();
    await onboarding.run("/onboarding");
    const onboardingFirstLine = onboarding.out.text().split("\n").find((line) => line.trim().length > 0);
    expect(onboardingFirstLine).toContain("New here? /getstarted walks you through setup step by step.");

    const json = createHarness();
    await json.run("/setup --json");
    expect(json.out.text()).not.toContain("New here?");
  });

  it("routes /setup status as a typed no-model onboarding status receipt", async () => {
    const h = createHarness();

    await h.run("/setup --json");
    await h.run("/setup status");

    expect(h.modelCalls()).toBe(0);
    const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setup\":"));
    expect(jsonLine).toBeDefined();
    expect(JSON.parse(jsonLine!) as unknown).toEqual({
      setup: expect.objectContaining({
        protocol: "omega-chat-setup-status/v0",
        command: "/setup status --json",
        status: "needs-setup",
        ok: false,
        project: "test-project",
        workspace: "/workspace",
        configPath: "/workspace/.omega/chat.config.json",
        safety: expect.objectContaining({
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }),
        commands: expect.objectContaining({
          next: "/setup next --json",
          progress: "/setup progress --json",
          bootstrap: "/setup bootstrap --json",
          questions: "/setup questions --json",
          wizard: "/setup wizard"
        }),
        bridge: expect.objectContaining({
          protocol: "omega-chat-setup-remediation-bridge/v0",
          command: "/setup status --json",
          sourceCommand: "/setup status --json",
          releaseCommand: "/release --json",
          status: "needs-project-config",
          answerFile: ".omega/setup.answers.json",
          nextCommand: "/setup bootstrap --write --yes --json",
          commandQueue: expect.objectContaining({
            mode: "first-run-setup",
            commands: expect.arrayContaining([
              "/setup status --json",
              "/setup next --json",
              "/setup bootstrap --json",
              "/setup plan --answers .omega/setup.answers.json --json",
              "/setup apply --answers .omega/setup.answers.json --yes --json",
              "/setup wizard"
            ]),
            noWriteCommands: expect.arrayContaining([
              "/setup status --json",
              "/setup bootstrap --json",
              "/setup plan --answers .omega/setup.answers.json --json"
            ]),
            writeCommands: [
              "/setup bootstrap --write --yes --json",
              "/setup apply --answers .omega/setup.answers.json --yes --json"
            ],
            interactiveCommands: ["/setup wizard"],
            topLevelCommandNotRun: true
          }),
          safety: expect.objectContaining({
            receiptOnly: true,
            runsCommands: false,
            commandExecution: false,
            topLevelCommandNotRun: true
          })
        }),
        next: "/setup bootstrap --write --yes --json"
      })
    });
    const parsed = JSON.parse(jsonLine!) as {
      setup: {
        checks: Array<{ name: string; ok: boolean; detail: string; next?: string }>;
        bridge: { commandPlans: Array<{ command: string; disposition: string; kind: string; execution: string }> };
        firstRunSummary: {
          protocol: string;
          exactNext: string;
          path: { phaseOrder: readonly string[]; deliveryBoundary: { defaultMessagingDelivery: string; liveMessagingDelivery: string } };
        };
        launchpad: {
          protocol: string;
          mode: string;
          nextCommand: string;
          displayNextCommand: string;
          path: readonly string[];
          displayLocalCheckCommands: readonly string[];
          displayManualHandoffCommand: string;
          hiddenBackendPolicy: { disposition: string };
          hiddenMessagingPolicy: { disposition: string };
          safety: {
            receiptOnly: boolean;
            commandsNotExecuted: boolean;
            localTerminalOnly: boolean;
            backendHeavyHiddenByDefault: boolean;
            writes: boolean;
            liveNetwork: boolean;
            modelTurn: boolean;
          };
        };
      };
    };
    expect(parsed.setup.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "provider", ok: true, detail: "echo / echo; local no-secret provider ready" }),
      expect.objectContaining({ name: "projectConfig", ok: false, next: "/setup bootstrap --write --yes --json" })
    ]));
    expect(parsed.setup.bridge.commandPlans).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/setup bootstrap --json", disposition: "safe-inspect", kind: "chat-command-only", execution: "not-run" }),
      expect.objectContaining({ command: "/setup apply --answers .omega/setup.answers.json --yes --json", disposition: "requires-write-confirmation", kind: "chat-stateful", execution: "not-run" }),
      expect.objectContaining({ command: "/setup wizard", disposition: "interactive", kind: "chat-interactive", execution: "not-run" })
    ]));
    expect(parsed.setup.firstRunSummary).toMatchObject({
      protocol: "omega-chat-setup-first-run-summary/v0",
      exactNext: "/setup bootstrap --write --yes --json",
      path: {
        phaseOrder: ["setup", "check", "verify", "smoke", "connect", "release"],
        deliveryBoundary: {
          defaultMessagingDelivery: "manual-paste",
          liveMessagingDelivery: "external-setup-required"
        }
      }
    });
    expect(parsed.setup.launchpad).toMatchObject({
      protocol: "omega-chat-setup-launchpad/v0",
      mode: "first-run-terminal",
      nextCommand: "/setup bootstrap --write --yes --json",
      displayNextCommand: "/setup bootstrap --write --yes",
      path: ["setup", "check", "verify", "smoke", "connect", "release"],
      displayLocalCheckCommands: ["/setup check", "/setup verify", "/setup smoke"],
      displayManualHandoffCommand: "/copy-context",
      hiddenBackendPolicy: { disposition: "hidden-until-explicit-provider-setup" },
      hiddenMessagingPolicy: { disposition: "manual-handoff-only" },
      safety: {
        receiptOnly: true,
        commandsNotExecuted: true,
        localTerminalOnly: true,
        backendHeavyHiddenByDefault: true,
        writes: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(h.out.text()).toContain("setup status:");
    expect(h.out.text()).toContain("receipt        omega-chat-setup-status/v0");
    expect(h.out.text()).toContain("bridge         omega-chat-setup-remediation-bridge/v0 · needs-project-config");
    expect(h.out.text()).toContain("launchpad      omega-chat-setup-launchpad/v0 · first-run-terminal");
    expect(h.out.text()).toContain("copy command   /setup bootstrap --write --yes");
    expect(h.out.text()).toContain("first-run      setup -> check -> verify -> smoke -> connect -> release");
    expect(h.out.text()).toContain("flow           /setup bootstrap --write --yes -> /setup plan --answers .omega/setup.answers.json -> /setup apply --answers .omega/setup.answers.json --yes -> /setup check -> /setup verify -> /setup smoke");
    expect(h.out.text()).toContain("verify         /setup check | /setup verify | /setup smoke");
    expect(h.out.text()).toContain("handoff        /copy-context (manual-paste; live delivery hidden)");
    expect(h.out.text()).toContain("hidden         backend/cloud/live messaging stay hidden until explicit receipt or provider setup");
    expect(h.out.text()).toContain("safety        writes=false secrets=false live=false model=false");
  });

  it("threads latest workflow cockpit evidence through setup status, guidance, and argument errors", async () => {
    const h = createHarness({ workflowReceipt: setupWorkflowReceipt() });

    await h.run("/setup --json");
    await h.run("/setup next");
    await h.run("/setup nope --json");

    expect(h.modelCalls()).toBe(0);
    const setupLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setup\":"));
    expect(setupLine).toBeDefined();
    const setup = JSON.parse(setupLine!) as {
      setup: {
        workflow: {
          summary: string;
          blocker: string;
          last: { available: boolean };
        };
        safety: { modelTurn: boolean };
      };
    };
    expect(setup.setup.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /setup --json before claiming setup readiness.",
      blocker: "needs setup: next action Inspect /setup --json before claiming setup readiness.",
      last: { available: true }
    });
    expect(setup.setup.safety.modelTurn).toBe(false);
    expect(h.out.text()).toContain("workflow      needs setup: next action Inspect /setup --json before claiming setup readiness.");

    const errorLine = h.out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    const error = JSON.parse(errorLine!) as {
      commandError: {
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(error.commandError.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /setup --json before claiming setup readiness.",
      last: { available: true }
    });
  });

  it("treats a written local echo config as setup-status ready", async () => {
    const h = createHarness({
      config: {
        backend: "echo",
        model: "echo",
        setup: {
          completedAt: "2026-06-20T00:00:00.000Z",
          smokePreference: "local-no-secret"
        }
      }
    });

    await h.run("/setup --json");

    expect(h.modelCalls()).toBe(0);
    const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setup\":"));
    expect(jsonLine).toBeDefined();
    const parsed = JSON.parse(jsonLine!) as {
      setup: {
        protocol: string;
        ok: boolean;
        status: string;
        next: string;
        checks: Array<{ name: string; ok: boolean; detail: string; next?: string }>;
      };
    };
    expect(parsed.setup).toMatchObject({
      protocol: "omega-chat-setup-status/v0",
      ok: true,
      status: "ready",
      next: "/readiness --json"
    });
    expect(parsed.setup.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "provider", ok: true, detail: "echo / echo; local no-secret provider ready" }),
      expect.objectContaining({ name: "projectConfig", ok: true, detail: "2026-06-20T00:00:00.000Z" })
    ]));
  });

  it("routes /setup next as a deterministic no-model onboarding receipt", async () => {
    const h = createHarness();

    await h.run("/setup next --json");
    await h.run("/setup quickstart");

    expect(h.modelCalls()).toBe(0);
    const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupNext\":"));
    expect(jsonLine).toBeDefined();
    expect(JSON.parse(jsonLine!) as unknown).toEqual({
      setupNext: expect.objectContaining({
        protocol: "omega-chat-setup-next/v0",
        command: "/setup next --json",
        aliases: ["/onboarding --json", "/onboard --json"],
        inventory: expect.objectContaining({
          protocol: "omega-chat-setup-inventory/v0",
          canonicalCommands: expect.objectContaining({
            status: "/setup status --json",
            next: "/setup next --json",
            bootstrap: "/setup bootstrap --json",
            apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
            wizard: "/setup wizard"
          }),
          aliases: expect.objectContaining({
            entrypoints: ["/onboarding", "/onboard"],
            nextEntrypoints: ["/setup next --json", "/onboarding --json", "/onboard --json"]
          }),
          answerFilePath: ".omega/setup.answers.json",
          safety: expect.objectContaining({
            writesByDefault: false,
            readsSecrets: false,
            liveNetworkByDefault: false,
            modelTurnByDefault: false
          })
        }),
        commandReference: expect.objectContaining({
          proofCommands: CHAT_SETUP_COMMAND_REFERENCE.proofCommands,
          routeInspectionCommands: CHAT_SETUP_COMMAND_REFERENCE.routeInspectionCommands,
          scriptSequence: EXPECTED_SETUP_SCRIPT_SEQUENCE,
          releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
          answerFileBootstrap: expect.objectContaining({
            answerFile: ".omega/setup.answers.json",
            commands: expect.objectContaining({
              dryRun: "/setup plan --answers .omega/setup.answers.json --json",
              apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
              check: "/setup check --json",
              verify: "/setup verify --json",
              smoke: "/setup smoke --json"
            })
          }),
          safeNextCommands: expect.arrayContaining([
            "/now --json",
            "/setup bootstrap --json",
            "/setup check --json",
            "/setup verify --json",
            "/setup smoke --json",
            "/setup plan --answers .omega/setup.answers.json --json"
          ])
        }),
        answerFileBootstrap: expect.objectContaining({
          answerFile: ".omega/setup.answers.json",
          commands: expect.objectContaining({
            dryRun: "/setup plan --answers .omega/setup.answers.json --json",
            apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
            check: "/setup check --json",
            verify: "/setup verify --json",
            smoke: "/setup smoke --json"
          })
        }),
        safeNextCommands: expect.arrayContaining([
          "/now --json",
          "/setup bootstrap --json",
          "/setup check --json",
          "/setup verify --json",
          "/setup smoke --json",
          "/setup plan --answers .omega/setup.answers.json --json"
        ]),
        firstRunSummary: expect.objectContaining({
          protocol: "omega-chat-setup-first-run-summary/v0",
          mode: "terminal-first-run",
          status: "needs-project-config",
          exactNext: "/setup bootstrap --write --yes --json",
          path: expect.objectContaining({
            protocol: "omega-chat-setup-first-run-path/v0",
            phaseOrder: ["setup", "check", "verify", "smoke", "connect", "release"],
            nextCommand: "/setup bootstrap --write --yes --json",
            exactSequence: EXPECTED_FIRST_RUN_PATH_SEQUENCE,
            currentStep: expect.objectContaining({
              phase: "setup",
              command: "/setup bootstrap --write --yes --json",
              sequenceCommand: "/setup bootstrap --write --yes --json",
              sequencePosition: 2,
              writes: true,
              requiresConfirmation: true
            }),
            safety: expect.objectContaining({
              receiptOnly: true,
              runsCommands: false,
              writes: false,
              applyRequiresConfirmation: true,
              wizardRequiresConfirmation: true,
              backendRequiredWork: "receipt-only-hidden"
            })
          }),
          commands: {
            now: "/now --json",
            login: "/login --json",
            setupNext: "/setup next --json",
            questions: "/setup questions --json",
            smoke: "/setup smoke --json",
            connect: "/copy-context --json",
            terminalSetup: "/terminal-setup --json",
            home: "/home"
          },
          order: ["/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
          next: ["/setup bootstrap --write --yes --json", "/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
          safety: expect.objectContaining({
            deterministic: true,
            receiptOnly: true,
            runsCommands: false,
            modelTurn: false
          })
        }),
        bridge: expect.objectContaining({
          protocol: "omega-chat-setup-remediation-bridge/v0",
          command: "/setup next --json",
          sourceCommand: "/setup next --json",
          releaseCommand: "/release --json",
          status: "needs-project-config",
          answerFile: ".omega/setup.answers.json",
          nextCommand: "/setup bootstrap --write --yes --json",
          commandQueue: expect.objectContaining({
            mode: "first-run-setup",
            noWriteCommands: expect.arrayContaining([
              "/setup status --json",
              "/setup next --json",
              "/setup bootstrap --json",
              "/setup plan --answers .omega/setup.answers.json --json"
            ]),
            writeCommands: [
              "/setup bootstrap --write --yes --json",
              "/setup apply --answers .omega/setup.answers.json --yes --json"
            ],
            interactiveCommands: ["/setup wizard"],
            topLevelCommandNotRun: true
          }),
          safety: expect.objectContaining({
            receiptOnly: true,
            runsCommands: false,
            commandExecution: false,
            topLevelCommandNotRun: true
          })
        }),
        status: "needs-project-config",
        next: "/setup bootstrap --write --yes --json",
        safety: expect.objectContaining({
          writes: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        })
      })
    });
    const parsedNext = JSON.parse(jsonLine!) as {
      setupNext: {
	      setupRequiredGuidance: {
	        protocol: string;
          cause: string;
          priority: {
            protocol: string;
            policy: string;
            next: string[];
            stages: Array<{ order: number; id: string; ownerCommand: string }>;
          };
          shortcuts: Array<{ key: string; label: string; command: string; aliases: readonly string[] }>;
          activationHandoff: {
            protocol: string;
            status: string;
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
              writes: boolean;
              readsSecrets: boolean;
              liveNetwork: boolean;
              modelTurn: boolean;
              secretsPrinted: boolean;
              liveSmokeRequiresExplicitFlag: boolean;
            };
          };
          actions: Record<string, { command: string; alternatives: readonly string[] }>;
          componentReceipts: Record<string, { command: string; componentId: string; localModules: readonly string[]; delivery: string; next: readonly string[]; safety: { liveNetwork: boolean; modelTurn: boolean } }>;
          firstRunSummary: {
            protocol: string;
            exactNext: string;
            commands: { now: string; login: string; setupNext: string; questions: string; smoke: string; connect: string; terminalSetup: string; home: string };
            order: string[];
            next: string[];
          };
          safety: { readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        priority: {
          protocol: string;
          policy: string;
          next: string[];
          stages: Array<{ order: number; id: string; ownerCommand: string }>;
        };
        firstRunSummary: {
          protocol: string;
          exactNext: string;
          commands: { now: string; login: string; setupNext: string; questions: string; smoke: string; connect: string; terminalSetup: string; home: string };
          order: string[];
          next: string[];
        };
        nextActions: {
          provider: { command: string; alternatives: readonly string[] };
          auth: { command: string; alternatives: readonly string[] };
          sandbox: { command: string; alternatives: readonly string[] };
          apps: { command: string; alternatives: readonly string[] };
          connect: { command: string; alternatives: readonly string[] };
        };
        componentReceipts: Record<string, { command: string; componentId: string; localModules: readonly string[]; delivery: string; next: readonly string[]; safety: { liveNetwork: boolean; modelTurn: boolean } }>;
        firstRunChecklist: {
          protocol: string;
          mode: string;
          order: ReadonlyArray<"provider" | "auth" | "sandbox" | "apps" | "connect" | "channels" | "verify">;
          items: Record<"provider" | "auth" | "sandbox" | "apps" | "connect" | "channels" | "verify", { command: string; execution: string; safety: { writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean; commandExecution: boolean; topLevelCommandNotRun: boolean } }>;
          safety: { deterministic: boolean; receiptOnly: boolean; runsCommands: boolean; writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean; commandExecution: boolean; topLevelCommandNotRun: boolean };
          next: string;
        };
      };
    };
    expect(parsedNext.setupNext.setupRequiredGuidance).toMatchObject({
      protocol: "omega-chat-setup-required-guidance/v0",
      cause: "project-config",
      firstRunEntrypoint: "/instructions --json",
      setupNext: "/onboarding --json",
      next: "/instructions --json",
      priority: expect.objectContaining({
        protocol: "omega-chat-release-priority/v0",
        policy: "pm-ordered-release-slices",
        next: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"],
        stages: [
          expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
          expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
          expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
          expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
          expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
        ]
      }),
      shortcuts: expect.arrayContaining([
        expect.objectContaining({ key: "0", label: "Now / status", command: "/now --json", aliases: expect.arrayContaining(["now", "cockpit"]) }),
        expect.objectContaining({ key: "1", label: "Instructions", command: "/instructions --json" }),
        expect.objectContaining({ key: "3", label: "Guided setup", command: "/setup wizard" }),
        expect.objectContaining({ key: "7", label: "Actions", command: "/actions --json" })
      ]),
      actions: {
        provider: expect.objectContaining({ command: "/setup bootstrap --write --yes --json" }),
        auth: expect.objectContaining({ command: "/setup smoke --json" }),
        sandbox: expect.objectContaining({
          command: "/setup verify --json",
          alternatives: expect.arrayContaining(["/sandbox --json", "/permissions --json"])
        }),
        apps: expect.objectContaining({
          command: "/apps --json",
          alternatives: expect.arrayContaining(["/capabilities --json", "/plugins --json"])
        }),
        connect: expect.objectContaining({
          command: "/copy-context --json",
          alternatives: expect.arrayContaining(["/handoff --json", "/channels --json"])
        })
      },
      safety: {
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsedNext.setupNext.componentReceipts).toMatchObject({
      memory: expect.objectContaining({
        componentId: "memory-learning",
        command: "/memory --json",
        localModules: expect.arrayContaining(["packages/cli/src/chat/memory-transparency-surface.ts"]),
        delivery: "local-receipt",
        next: expect.arrayContaining(["/memory conflicts --json", "/memory conflict policy --json"])
      }),
      tools: expect.objectContaining({
        componentId: "tools-mcp-apps",
        command: "/tools --json",
        localModules: expect.arrayContaining(["packages/cli/src/chat/capability-surface.ts"]),
        next: expect.arrayContaining(["/capabilities --json", "/tools --json"])
      }),
      mcp: expect.objectContaining({
        componentId: "tools-mcp-apps",
        command: "/mcp list --json",
        localModules: expect.arrayContaining(["packages/cli/src/chat/mcp-bridge.ts"]),
        next: expect.arrayContaining(["/mcp --json", "/resources --json", "/prompts --json"])
      }),
      realtime: expect.objectContaining({
        componentId: "realtime-notifications",
        command: "/realtime --json",
        localModules: expect.arrayContaining(["packages/cli/src/chat/realtime-surface.ts", "packages/cli/src/chat/notifications-surface.ts"]),
        delivery: "receipt-only-until-explicit-live",
        next: expect.arrayContaining(["/realtime list --json", "/realtime notifications --once --json"])
      }),
      permissions: expect.objectContaining({
        componentId: "safety-health",
        command: "/permissions --json",
        localModules: expect.arrayContaining(["packages/cli/src/chat/safety-controls-surface.ts"]),
        next: expect.arrayContaining(["/permissions queue --json", "/permissions grants --json"])
      }),
      tasks: expect.objectContaining({
        componentId: "society-team",
        command: "/tasks --json",
        localModules: expect.arrayContaining(["packages/cli/src/chat/team-surface.ts"]),
        next: expect.arrayContaining(["/agents --json", "/society --json", "/task <id> --json"])
      })
    });
    expect(parsedNext.setupNext.setupRequiredGuidance.componentReceipts).toMatchObject(parsedNext.setupNext.componentReceipts);
    for (const receipt of Object.values(parsedNext.setupNext.componentReceipts)) {
      expect(receipt.safety).toMatchObject({ liveNetwork: false, modelTurn: false });
    }
    expect(parsedNext.setupNext.priority).toMatchObject({
      protocol: "omega-chat-release-priority/v0",
      policy: "pm-ordered-release-slices",
      next: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"],
      stages: [
        expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
        expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
        expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
        expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
        expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
      ]
    });
    expect(parsedNext.setupNext.firstRunSummary).toMatchObject({
      protocol: "omega-chat-setup-first-run-summary/v0",
      exactNext: "/setup bootstrap --write --yes --json",
      commands: {
        now: "/now --json",
        login: "/login --json",
        setupNext: "/setup next --json",
        questions: "/setup questions --json",
        smoke: "/setup smoke --json",
        connect: "/copy-context --json",
        terminalSetup: "/terminal-setup --json",
        home: "/home"
      },
      order: ["/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"],
      next: ["/setup bootstrap --write --yes --json", "/now --json", "/setup next --json", "/setup smoke --json", "/copy-context --json", "/terminal-setup --json", "/home"]
    });
    expect(parsedNext.setupNext.setupRequiredGuidance.firstRunSummary).toMatchObject({
      protocol: "omega-chat-setup-first-run-summary/v0",
      exactNext: "/instructions --json",
      commands: expect.objectContaining({
        now: "/now --json",
        login: "/login --json",
        setupNext: "/setup next --json",
        smoke: "/setup smoke --json",
        connect: "/copy-context --json",
        terminalSetup: "/terminal-setup --json",
        home: "/home"
      })
    });
    expect(parsedNext.setupNext.setupRequiredGuidance.activationHandoff).toEqual(expect.objectContaining({
      protocol: "omega-chat-setup-activation-handoff/v0",
      status: "not-run",
      restartCommand: "omega chat --backend echo --model echo",
      nextCommand: "/instructions --json",
      commandSequence: expect.objectContaining({
        inspect: ["/setup next --json", "/setup progress --json", "/setup bootstrap --json"],
        configure: expect.arrayContaining(["/instructions --json", "/onboarding --json", "/setup wizard", "omega setup", "/setup apply --answers .omega/setup.answers.json --yes --json"]),
        verify: ["/setup check --json", "/setup verify --json", "/setup smoke --json"],
        manualHandoff: CHAT_MANUAL_HANDOFF_COMMANDS,
        optionalLive: ["/setup smoke --live --json"],
        startChat: "omega chat --backend echo --model echo"
      }),
      deliveryBoundary: expect.objectContaining({
        defaultMessagingDelivery: "manual-paste",
        liveMessagingDelivery: "external-setup-required",
        backendRequiredDelivery: "receipt-only-hidden",
        manualHandoffCommand: "/copy-context --json"
      }),
      safety: expect.objectContaining({
        runsCommands: false,
        commandExecution: false,
        writes: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        secretsPrinted: false,
        liveSmokeRequiresExplicitFlag: true
      })
    }));
    expect(parsedNext.setupNext.setupRequiredGuidance.activationHandoff.restartFromWorkspaceCommand).toContain("--workspace /workspace");
	    expect(parsedNext.setupNext.nextActions.auth.command).toBe("/setup smoke --json");
    expect(parsedNext.setupNext.nextActions.sandbox.command).toBe("/setup verify --json");
    expect(parsedNext.setupNext.nextActions.apps.command).toBe("/apps --json");
    expect(parsedNext.setupNext.nextActions.connect.command).toBe("/copy-context --json");
    expect(parsedNext.setupNext.firstRunChecklist).toMatchObject({
      protocol: "omega-chat-setup-first-run-checklist/v0",
      mode: "command-only-receipt",
      order: ["provider", "auth", "sandbox", "apps", "connect", "channels", "verify"],
      safety: {
        deterministic: true,
        receiptOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        commandExecution: false,
        topLevelCommandNotRun: true
      },
      next: "/setup bootstrap --write --yes --json"
    });
    expect(parsedNext.setupNext.firstRunChecklist.items.provider.command).toBe("/setup bootstrap --write --yes --json");
    expect(parsedNext.setupNext.firstRunChecklist.items.auth.command).toBe("/setup smoke --json");
    expect(parsedNext.setupNext.firstRunChecklist.items.sandbox.command).toBe("/setup verify --json");
    expect(parsedNext.setupNext.firstRunChecklist.items.apps.command).toBe("/apps --json");
    expect(parsedNext.setupNext.firstRunChecklist.items.connect.command).toBe("/copy-context --json");
    expect(parsedNext.setupNext.firstRunChecklist.items.channels.command).toBe("/copy-context --json");
    expect(parsedNext.setupNext.firstRunChecklist.items.verify.command).toBe("/setup verify --json");
    for (const itemId of parsedNext.setupNext.firstRunChecklist.order) {
      expect(parsedNext.setupNext.firstRunChecklist.items[itemId]?.execution).toBe("not-run");
      expect(parsedNext.setupNext.firstRunChecklist.items[itemId]?.safety).toEqual({
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        commandExecution: false,
        topLevelCommandNotRun: true
      });
    }
    // The human render is now a compact plain-language card; the full runbook (paths, headless
    // flow, checklists, component receipts, shortcut grids) lives only in the JSON receipt above.
    expect(h.out.text()).toContain("Setup — ");
    expect(h.out.text()).toContain("Next: /setup bootstrap --write --yes --json");
    expect(h.out.text()).toContain("Why: project chat setup has not been written; create the no-secret answer file, review the plan, then apply or use the wizard");
    expect(h.out.text()).toContain("/setup wizard walks you through it");
    expect(h.out.text()).toContain("Details: /setup next --json has the full setup report.");
    expect(h.out.text()).not.toContain("setup next:");
    expect(h.out.text()).not.toContain("setup actions:");
    expect(h.out.text()).not.toContain("cockpit       /now --json");
  });

  it("adds provider auth sandbox and apps actions to /setup check receipts", async () => {
    const h = createHarness({
      cfgArgs: ["--backend", "anthropic"],
      model: "claude-sonnet-4-6"
    });

    await h.run("/setup check --json");
    await h.run("/setup check");

    expect(h.modelCalls()).toBe(0);
    const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupCheck\":"));
    expect(jsonLine).toBeDefined();
    const parsed = JSON.parse(jsonLine!) as {
      setupCheck: {
        protocol: string;
        setupRequiredGuidance: {
          protocol: string;
          cause: string;
          priority: { protocol: string; policy: string; next: string[] };
          shortcuts: Array<{ key: string; command: string }>;
          actions: Record<string, { command: string; alternatives: readonly string[] }>;
          safety: { writes: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        nextActions: {
          provider: { command: string; alternatives: readonly string[] };
          auth: { command: string; alternatives: readonly string[] };
          sandbox: { command: string; alternatives: readonly string[] };
          apps: { command: string; alternatives: readonly string[] };
          connect: { command: string; alternatives: readonly string[] };
        };
      };
    };
    expect(parsed.setupCheck.protocol).toBe("omega-chat-setup-check/v0");
    expect(parsed.setupCheck.setupRequiredGuidance).toMatchObject({
      protocol: "omega-chat-setup-required-guidance/v0",
      cause: "project-config",
      priority: expect.objectContaining({
        protocol: "omega-chat-release-priority/v0",
        policy: "pm-ordered-release-slices",
        next: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"]
      }),
      shortcuts: expect.arrayContaining([
        expect.objectContaining({ key: "0", command: "/now --json" }),
        expect.objectContaining({ key: "1", command: "/instructions --json" }),
        expect.objectContaining({ key: "3", command: "/setup wizard" }),
        expect.objectContaining({ key: "7", command: "/actions --json" })
      ]),
      actions: {
        provider: expect.objectContaining({ command: "/setup bootstrap --write --yes --json" }),
        auth: expect.objectContaining({
          command: "/login --json",
          alternatives: expect.arrayContaining(["omega login anthropic --api-key", "omega auth login --anthropic --api-key", "set ANTHROPIC_API_KEY in the chat environment", "omega setup"])
        }),
        sandbox: expect.objectContaining({ command: "/setup verify --json" }),
        apps: expect.objectContaining({ command: "/apps --json" }),
        connect: expect.objectContaining({ command: "/copy-context --json" })
      },
      safety: {
        writes: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.setupCheck.nextActions.provider.command).toBe("/setup bootstrap --write --yes --json");
    expect(parsed.setupCheck.nextActions.auth.command).toBe("/login --json");
    expect(parsed.setupCheck.nextActions.sandbox.command).toBe("/setup verify --json");
    expect(parsed.setupCheck.nextActions.apps.command).toBe("/apps --json");
    expect(parsed.setupCheck.nextActions.connect.command).toBe("/copy-context --json");
    // Human render: the check table plus the compact fix tail; the action grids, shortcut rows,
    // and first-run summary stay JSON-only (asserted via nextActions above).
    expect(h.out.text()).toContain("setup check:");
    expect(h.out.text()).toContain("Next: ");
    expect(h.out.text()).toContain("Restart to pick up changes: ");
    expect(h.out.text()).toContain("Details: /setup next --json has the full setup report.");
    expect(h.out.text()).not.toContain("setup actions:");
    expect(h.out.text()).not.toContain("cockpit       /now --json");
    expect(h.out.text()).not.toContain("sk-ant");
  });

  it("routes /setup progress as a deterministic no-model onboarding progress receipt", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const h = createHarness();

    await h.run("/setup progress --json");
    await h.run("/setup left");

    expect(h.modelCalls()).toBe(0);
    const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupProgress\":"));
    expect(jsonLine).toBeDefined();
    expect(JSON.parse(jsonLine!) as unknown).toEqual({
      setupProgress: expect.objectContaining({
        protocol: "omega-chat-setup-progress/v0",
        ok: false,
        required: {
          done: 1,
          total: 4,
          remaining: 3,
          percent: 25
        },
        blockers: ["project-config", "verification", "smoke"],
        commandSequence: EXPECTED_SETUP_SCRIPT_SEQUENCE,
        firstRunSummary: expect.objectContaining({
          protocol: "omega-chat-setup-first-run-summary/v0",
          exactNext: "/setup bootstrap --write --yes --json",
          commands: {
            now: "/now --json",
            login: "/login --json",
            setupNext: "/setup next --json",
            questions: "/setup questions --json",
            smoke: "/setup smoke --json",
            connect: "/copy-context --json",
            terminalSetup: "/terminal-setup --json",
            home: "/home"
          }
        }),
        safety: expect.objectContaining({
          writes: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        })
      })
    });
    expect(h.out.text()).toContain("setup progress:");
    expect(h.out.text()).toContain("required       1/4 (25%)");
    expect(h.out.text()).toContain("next step      project-config -> /setup bootstrap --write --yes --json");
    expect(h.out.text()).toContain("copy command   /setup bootstrap --write --yes --json");
    expect(h.out.text()).toContain("boundary       handoff /copy-context --json (manual-paste; live=external-setup-required); backend receipt-only-hidden");
    expect(h.out.text()).toContain("hidden backend 3 commands; visible only in --json backendBoundaryPolicy");
    expect(h.out.text()).toContain("path           project-config:next -> provider:done -> verification:blocked -> smoke:blocked -> tools-team:optional -> manual-handoff:pending -> readiness:pending -> release:pending");
    expect(h.out.text()).toContain("path detail:");
    expect(h.out.text()).toContain("01. next     project-config /setup bootstrap --write --yes --json [confirmed-local-write]");
    expect(h.out.text()).toMatch(/03\. blocked\s+verification\s+\/setup verify --json \[local-receipt\]/);
    expect(h.out.text()).toMatch(/04\. blocked\s+smoke\s+\/setup smoke --json \[local-receipt\]/);
    expect(h.out.text()).toContain("06. pending  manual-handoff /copy-context --json [manual-handoff]");
    expect(h.out.text()).toContain("action plan:");
    expect(h.out.text()).toContain("next              /setup bootstrap --write --yes --json");
    expect(h.out.text()).toContain("apply             /setup apply --answers .omega/setup.answers.json --yes --json (writes, confirm)");
    expect(h.out.text()).toContain("release sequence:");
    expect(h.out.text()).toContain("/setup smoke --json -> /copy-context --json -> /readiness --json");
  });

  it("routes /setup smoke with a stored Connect credential when the env var is absent", async () => {
    const h = createHarness({
      cfgArgs: ["--backend", "anthropic"],
      model: "claude-sonnet-4-6",
      resolveStoredCredentials: async () => ({
        ok: true,
        vendors: ["anthropic"],
        backends: ["anthropic"]
      })
    });

    await h.run("/setup smoke --json");

    expect(h.modelCalls()).toBe(0);
    const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupSmoke\":"));
    expect(jsonLine).toBeDefined();
    expect(h.out.text()).not.toContain("sk-ant");
    const parsed = JSON.parse(jsonLine!) as {
      setupSmoke: {
        ok: boolean;
        checks: Array<{ name: string; level: string; ok: boolean; detail: string; next?: string }>;
      };
    };
    expect(parsed.setupSmoke.ok).toBe(true);
    expect(parsed.setupSmoke.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "credentials",
        level: "required",
        ok: true,
        detail: "anthropic stored credential present (value redacted)"
      })
    ]));
  });

  it("routes /setup smoke credential-store permission failures as safe blockers", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-setup-credentials-"));
    const secret = "sk-ant-api03-SHOULD-NOT-PRINT";
    try {
      const file = path.join(home, "connect.json");
      writeFileSync(file, JSON.stringify({
        version: 1,
        tosAcknowledged: false,
        credentials: {
          anthropic: {
            vendor: "anthropic",
            authMode: "apiKey",
            secret
          }
        }
      }), "utf8");
      chmodSync(file, 0o644);
      const h = createHarness({
        cfgArgs: ["--backend", "anthropic"],
        model: "claude-sonnet-4-6",
        resolveStoredCredentials: () => inspectSetupStoredCredentials({ OMEGA_HOME: home } as NodeJS.ProcessEnv)
      });

      await h.run("/setup smoke --json");

      const output = h.out.text();
      expect(output).not.toContain(secret);
      const jsonLine = output.split("\n").find((line) => line.startsWith("{\"setupSmoke\":"));
      expect(jsonLine).toBeDefined();
      const parsed = JSON.parse(jsonLine!) as {
        setupSmoke: {
          ok: boolean;
          status: string;
          checks: Array<{ name: string; level: string; ok: boolean; detail: string; next?: string }>;
        };
      };
      expect(parsed.setupSmoke.ok).toBe(false);
      expect(parsed.setupSmoke.status).toBe("blocked");
      expect(parsed.setupSmoke.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "credentialStore",
          level: "required",
          ok: false,
          detail: expect.stringContaining("permissions are unsafe"),
          next: "fix credential store permissions or run omega setup"
        })
      ]));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("accepts Windows credential-store metadata with POSIX mode bits", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-setup-credentials-win32-"));
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      const file = path.join(home, "connect.json");
      writeFileSync(file, JSON.stringify({ version: 1, credentials: {} }), "utf8");
      chmodSync(file, 0o644);
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
      expect((await inspectSetupStoredCredentials({ OMEGA_HOME: home } as NodeJS.ProcessEnv)).ok).toBe(true);
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("routes /setup bootstrap as a deterministic no-model answer-file receipt", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const h = createHarness();

    await h.run("/setup bootstrap --json");
    await h.run("/onboarding bootstrap");

    expect(h.modelCalls()).toBe(0);
    const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupBootstrap\":"));
    expect(jsonLine).toBeDefined();
    expect(JSON.parse(jsonLine!) as unknown).toEqual({
      setupBootstrap: expect.objectContaining({
        protocol: "omega-chat-setup-bootstrap/v0",
        command: "/setup bootstrap --json",
        aliases: ["/onboarding bootstrap --json", "/onboard bootstrap --json"],
        answerFile: expect.objectContaining({
          path: ".omega/setup.answers.json",
          absolutePath: "/workspace/.omega/setup.answers.json",
          shape: "chat-config"
        }),
        commands: expect.objectContaining({
          inspect: "/setup questions --json",
          dryRun: "/setup plan --answers .omega/setup.answers.json --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
          check: "/setup check --json",
          accept: ["/readiness --json", "/workflow m1 --json", "/acceptance --json", "/release --json"],
          handoff: CHAT_MANUAL_HANDOFF_COMMANDS,
          sequence: expect.arrayContaining(["/copy-context --json", "/acceptance --json", "/release --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS.slice(1)])
        }),
        releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
        safety: expect.objectContaining({
          writes: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        })
      })
    });
    expect(h.out.text()).toContain("setup bootstrap:");
    expect(h.out.text()).toContain("answer file    .omega/setup.answers.json");
    expect(h.out.text()).toContain("dry run        /setup plan --answers .omega/setup.answers.json --json");
    expect(h.out.text()).toContain("check          /setup check --json");
    expect(h.out.text()).toContain("accept         /readiness --json | /workflow m1 --json | /acceptance --json | /release --json");
    expect(h.out.text()).toContain("release seq    /release package --json -> releasePackage.finalSequence (omega-chat-m1-release-package-sequence/v0)");
  });

  it("keeps /setup bootstrap --json read-only in a writable workspace", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-surface-bootstrap-readonly-"));
    try {
      const answerPath = path.join(workspace, ".omega", "setup.answers.json");
      const h = createHarness({ workspaceRoot: workspace });

      await h.run("/setup bootstrap --json");

      expect(h.modelCalls()).toBe(0);
      expect(existsSync(answerPath)).toBe(false);
      const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupBootstrap\":"));
      expect(jsonLine).toBeDefined();
      const parsed = JSON.parse(jsonLine!) as {
        setupBootstrap: {
          ok: boolean;
          command: string;
          target: { path: string; absolutePath: string; workspaceLocal: boolean };
          status: string;
          wrote: boolean;
          skipped: boolean;
          reason: string;
          nextCommands: { plan: string; apply: string; check: string };
          safety: { writes: boolean; writeRequested: boolean; confirmed: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
      };
      expect(parsed.setupBootstrap).toMatchObject({
        ok: true,
        command: "/setup bootstrap --json",
        target: {
          path: ".omega/setup.answers.json",
          absolutePath: answerPath,
          workspaceLocal: true
        },
        status: "read-only",
        wrote: false,
        skipped: true,
        reason: "read_only_default",
        nextCommands: {
          plan: "/setup plan --answers .omega/setup.answers.json --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
          check: "/setup check --json"
        },
        safety: {
          writes: false,
          writeRequested: false,
          confirmed: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("writes the no-secret setup answers template with explicit bootstrap confirmation", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-surface-bootstrap-write-"));
    try {
      const answerPath = path.join(workspace, ".omega", "setup.answers.json");
      const h = createHarness({ workspaceRoot: workspace });

      await h.run("/setup bootstrap --write --yes --json");

      expect(h.modelCalls()).toBe(0);
      expect(existsSync(answerPath)).toBe(true);
      const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupBootstrap\":"));
      expect(jsonLine).toBeDefined();
      const parsed = JSON.parse(jsonLine!) as {
        setupBootstrap: {
          ok: boolean;
          command: string;
          target: { path: string; absolutePath: string; workspaceLocal: boolean };
          answerFile: { template: ChatConfig };
          status: string;
          wrote: boolean;
          skipped: boolean;
          nextCommands: { plan: string; apply: string; check: string };
          safety: { writes: boolean; writeRequested: boolean; writesAnswerFile: boolean; writesProjectConfig: boolean; confirmed: boolean; readsSecrets: boolean; secretValues: boolean };
        };
      };
      expect(parsed.setupBootstrap).toMatchObject({
        ok: true,
        command: "/setup bootstrap --write --yes --json",
        target: {
          path: ".omega/setup.answers.json",
          absolutePath: answerPath,
          workspaceLocal: true
        },
        status: "written",
        wrote: true,
        skipped: false,
        nextCommands: {
          plan: "/setup plan --answers .omega/setup.answers.json --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
          check: "/setup check --json"
        },
        safety: {
          writes: true,
          writeRequested: true,
          writesAnswerFile: true,
          writesProjectConfig: false,
          confirmed: true,
          readsSecrets: false,
          secretValues: false
        }
      });
      const written = JSON.parse(readFileSync(answerPath, "utf8")) as ChatConfig;
      expect(written).toEqual(parsed.setupBootstrap.answerFile.template);
      expect(written.mcpServers).toBeUndefined();
      expect(JSON.stringify(written)).not.toMatch(/authToken|password|api[_-]?key|credential/i);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("skips bootstrap template writes when setup answers already exist", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-surface-bootstrap-existing-"));
    try {
      const answerDir = path.join(workspace, ".omega");
      const answerPath = path.join(answerDir, "setup.answers.json");
      const existing = `${JSON.stringify({ backend: "echo", model: "keep-existing" }, null, 2)}\n`;
      mkdirSync(answerDir, { recursive: true });
      writeFileSync(answerPath, existing, "utf8");
      const h = createHarness({ workspaceRoot: workspace });

      await h.run("/setup bootstrap --write --yes --json");

      expect(h.modelCalls()).toBe(0);
      expect(readFileSync(answerPath, "utf8")).toBe(existing);
      const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupBootstrap\":"));
      expect(jsonLine).toBeDefined();
      const parsed = JSON.parse(jsonLine!) as {
        setupBootstrap: {
          ok: boolean;
          status: string;
          wrote: boolean;
          skipped: boolean;
          reason: string;
          safety: { writes: boolean; writeRequested: boolean; confirmed: boolean };
        };
      };
      expect(parsed.setupBootstrap).toMatchObject({
        ok: true,
        status: "already-exists",
        wrote: false,
        skipped: true,
        reason: "setup_answers_already_exists",
        safety: {
          writes: false,
          writeRequested: true,
          confirmed: true
        }
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("skips bootstrap template writes without explicit confirmation", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-surface-bootstrap-unconfirmed-"));
    try {
      const answerPath = path.join(workspace, ".omega", "setup.answers.json");
      const h = createHarness({ workspaceRoot: workspace });

      await h.run("/setup bootstrap --write --json");

      expect(h.modelCalls()).toBe(0);
      expect(existsSync(answerPath)).toBe(false);
      expect(h.out.text()).not.toContain("commandError");
      const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupBootstrap\":"));
      expect(jsonLine).toBeDefined();
      const parsed = JSON.parse(jsonLine!) as {
        setupBootstrap: {
          ok: boolean;
          command: string;
          status: string;
          wrote: boolean;
          skipped: boolean;
          reason: string;
          next: string;
          nextCommands: { plan: string; apply: string; check: string };
          safety: { writes: boolean; writeRequested: boolean; confirmed: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
      };
      expect(parsed.setupBootstrap).toMatchObject({
        ok: false,
        command: "/setup bootstrap --write --json",
        status: "missing-confirmation",
        wrote: false,
        skipped: true,
        reason: "setup_bootstrap_write_not_confirmed",
        next: "/setup bootstrap --write --yes --json",
        nextCommands: {
          plan: "/setup plan --answers .omega/setup.answers.json --json",
          apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
          check: "/setup check --json"
        },
        safety: {
          writes: false,
          writeRequested: true,
          confirmed: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("routes /setup plan --answers and /setup dry-run as chat-native no-write answer-file previews", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-surface-plan-"));
    try {
      const answerDir = path.join(workspace, ".omega");
      mkdirSync(answerDir, { recursive: true });
      writeFileSync(path.join(answerDir, "setup.answers.json"), JSON.stringify({
        backend: "echo",
        model: "fixture-plan",
        setup: {
          projectInstructions: "Surface plan should preview without writing.",
          commands: { test: "pnpm vitest setup-surface.test.ts" },
          smokePreference: "local-no-secret",
          sandboxRoots: ["."]
        }
      }), "utf8");
      const h = createHarness({ workspaceRoot: workspace });

      await h.run("/setup plan --answers .omega/setup.answers.json --json");
      await h.run("/setup dry-run --answers .omega/setup.answers.json --json");

      expect(h.modelCalls()).toBe(0);
      const planLines = h.out.text().split("\n").filter((line) => line.startsWith("{\"setupPlan\":"));
      expect(planLines).toHaveLength(2);
      const parsedPlans = planLines.map((line) => JSON.parse(line) as {
        setupPlan: {
          protocol: string;
          ok: boolean;
          command: string;
          writes: boolean;
          answers: { source: string; inline: boolean };
          proposedConfig: { model?: string; setup?: { projectInstructions?: string } };
          next: string;
        };
      });
      for (const parsed of parsedPlans) {
        expect(parsed.setupPlan).toMatchObject({
          protocol: "omega-chat-setup-plan/v0",
          ok: true,
          command: "/setup plan --answers .omega/setup.answers.json --json",
          writes: false,
          answers: {
            source: path.join(workspace, ".omega", "setup.answers.json"),
            inline: false
          },
          proposedConfig: {
            model: "fixture-plan",
            setup: {
              projectInstructions: "Surface plan should preview without writing."
            }
          },
          next: "/setup apply --answers .omega/setup.answers.json --yes --json"
        });
      }
      expect(() => readFileSync(path.join(workspace, ".omega", "chat.config.json"), "utf8")).toThrow();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("returns typed no-turn answer-file preview errors for missing and invalid answer paths", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-surface-plan-errors-"));
    try {
      const h = createHarness({ workspaceRoot: workspace });

      await h.run("/setup plan --answers .omega/missing.answers.json --json");
      await h.run("/setup dry-run --answers ../setup.answers.json --json");

      expect(h.modelCalls()).toBe(0);
      expect(h.out.text()).not.toContain("commandError");
      expect(() => readFileSync(path.join(workspace, ".omega", "chat.config.json"), "utf8")).toThrow();
      const planLines = h.out.text().split("\n").filter((line) => line.startsWith("{\"setupPlan\":"));
      expect(planLines).toHaveLength(2);
      const parsedPlans = planLines.map((line) => JSON.parse(line) as {
        setupPlan: {
          protocol: string;
          ok: boolean;
          command: string;
          writes: boolean;
          reason: string;
          checks: Array<{ name: string; ok: boolean; detail: string }>;
          next: string;
        };
      });

      expect(parsedPlans[0]!.setupPlan).toEqual(expect.objectContaining({
        protocol: "omega-chat-setup-plan/v0",
        ok: false,
        command: "/setup plan --answers .omega/missing.answers.json --json",
        writes: false,
        reason: expect.stringContaining("could_not_read_setup_answers:"),
        checks: expect.arrayContaining([
          expect.objectContaining({
            name: "answers",
            ok: false,
            detail: expect.stringContaining("could_not_read_setup_answers:")
          }),
          expect.objectContaining({ name: "configWrite", ok: true, detail: "preview only; no file written" }),
          expect.objectContaining({ name: "secrets", ok: true, detail: "no secret values read or stored" })
        ]),
        next: "/setup bootstrap --write --yes --json"
      }));
      expect(parsedPlans[1]!.setupPlan).toEqual(expect.objectContaining({
        protocol: "omega-chat-setup-plan/v0",
        ok: false,
        command: "/setup plan --answers ../setup.answers.json --json",
        writes: false,
        reason: "answers_path_outside_workspace",
        checks: expect.arrayContaining([
          expect.objectContaining({ name: "answers", ok: false, detail: "answers_path_outside_workspace" }),
          expect.objectContaining({ name: "configWrite", ok: true, detail: "preview only; no file written" }),
          expect.objectContaining({ name: "secrets", ok: true, detail: "no secret values read or stored" })
        ]),
        next: "/setup bootstrap --write --yes --json"
      }));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("routes /setup apply as a chat-native answer-file write receipt", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-surface-apply-"));
    try {
      const answerDir = path.join(workspace, ".omega");
      mkdirSync(answerDir, { recursive: true });
      writeFileSync(path.join(answerDir, "setup.answers.json"), JSON.stringify({
        backend: "echo",
        model: "fixture-apply",
        setup: {
          projectInstructions: "Surface apply should write without a shell command.",
          commands: { test: "pnpm vitest setup-surface.test.ts" },
          smokePreference: "local-no-secret",
          sandboxRoots: ["."]
        }
      }), "utf8");
      const h = createHarness({ workspaceRoot: workspace });

      await h.run("/setup apply --answers .omega/setup.answers.json --yes --json");

      expect(h.modelCalls()).toBe(0);
      const jsonLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupApply\":"));
      expect(jsonLine).toBeDefined();
      const parsed = JSON.parse(jsonLine!) as {
        setupApply: {
          protocol: string;
          ok: boolean;
          wrote: boolean;
          command: string;
          file: string;
          answers: { source: string; inline: boolean };
          safety: { writesProjectConfig: boolean; confirmed: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
          config: { model?: string; setup?: { projectInstructions?: string; completedAt?: string } };
        };
      };
      expect(parsed.setupApply).toMatchObject({
        protocol: "omega-chat-setup-apply/v0",
        ok: true,
        wrote: true,
        command: "/setup apply --answers .omega/setup.answers.json --yes --json",
        file: path.join(workspace, ".omega", "chat.config.json"),
        answers: {
          source: path.join(workspace, ".omega", "setup.answers.json"),
          inline: false
        },
        safety: {
          writesProjectConfig: true,
          confirmed: true,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      });
      expect(parsed.setupApply.config.model).toBe("fixture-apply");
      expect(parsed.setupApply.config.setup?.completedAt).toEqual(expect.any(String));
      expect(parsed.setupApply.config.setup?.projectInstructions).toBe("Surface apply should write without a shell command.");
      const written = JSON.parse(readFileSync(path.join(workspace, ".omega", "chat.config.json"), "utf8")) as ChatConfig;
      expect(written.model).toBe("fixture-apply");
      expect(written.setup?.projectInstructions).toBe("Surface apply should write without a shell command.");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("prints provider auth sandbox and apps next actions after the setup wizard", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-surface-wizard-"));
    try {
      const h = createHarness({
        workspaceRoot: workspace,
        controlLines: [
          ...Array.from({ length: 24 }, () => "\n"),
          "yes\n"
        ]
      });

      await h.run("/setup wizard");

      expect(h.modelCalls()).toBe(0);
      expect(h.out.text()).toContain("setup wizard: wrote project config");
      expect(h.out.text()).toContain("receipt       omega-chat-setup-wizard-result/v0");
      // The per-area action grid moved to the JSON receipt; the human tail is the compact
      // next/restart/details card appended after the wizard result.
      expect(h.out.text()).toContain("Next: /instructions --json");
      expect(h.out.text()).toContain("Restart to pick up changes: omega chat --backend echo --model echo");
      expect(h.out.text()).toContain("Details: /setup next --json has the full setup report.");
      expect(h.out.text()).not.toContain("setup actions:");
      const written = JSON.parse(readFileSync(path.join(workspace, ".omega", "chat.config.json"), "utf8")) as ChatConfig;
      expect(written.setup?.completedAt).toEqual(expect.any(String));
      expect(written.setup?.sandboxRoots).toEqual([workspace]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("routes onboarding aliases across the setup flow without model turns", async () => {
    const h = createHarness();

    expect(h.command.aliases).toEqual(["/onboarding", "/onboard"]);
    await h.run("/onboarding --json");
    await h.run("/onboard --json");
    await h.run("/onboard bootstrap --json");
    await h.run("/onboarding progress --json");
    await h.run("/onboard questions --json");
    await h.run("/onboarding check --json");

    expect(h.modelCalls()).toBe(0);
    const setupNextLines = h.out.text().split("\n").filter((line) => line.startsWith("{\"setupNext\":"));
    expect(setupNextLines).toHaveLength(2);
    for (const line of setupNextLines) {
      expect(JSON.parse(line) as unknown).toEqual({
        setupNext: expect.objectContaining({
          protocol: "omega-chat-setup-next/v0",
          command: "/setup next --json",
          aliases: ["/onboarding --json", "/onboard --json"],
          safety: expect.objectContaining({
            writes: false,
            readsSecrets: false,
            liveNetwork: false,
            modelTurn: false
          })
        })
      });
    }
    const progressLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupProgress\":"));
    expect(progressLine).toBeDefined();
    expect(JSON.parse(progressLine!) as unknown).toEqual({
      setupProgress: expect.objectContaining({
        protocol: "omega-chat-setup-progress/v0",
        safety: expect.objectContaining({ writes: false, readsSecrets: false, liveNetwork: false, modelTurn: false })
      })
    });
    const questionsLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupQuestions\":"));
    expect(questionsLine).toBeDefined();
    expect(JSON.parse(questionsLine!) as unknown).toEqual({
      setupQuestions: expect.objectContaining({
        protocol: "omega-chat-setup-questions/v0",
        safety: expect.objectContaining({ writes: false, readsSecrets: false, liveNetwork: false, modelTurn: false })
      })
    });
    const checkLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupCheck\":"));
    expect(checkLine).toBeDefined();
    expect(JSON.parse(checkLine!) as unknown).toEqual({
      setupCheck: expect.objectContaining({
        protocol: "omega-chat-setup-check/v0",
        next: "/setup bootstrap --write --yes --json"
      })
    });
    const bootstrapLine = h.out.text().split("\n").find((line) => line.startsWith("{\"setupBootstrap\":"));
    expect(bootstrapLine).toBeDefined();
    expect(JSON.parse(bootstrapLine!) as unknown).toEqual({
      setupBootstrap: expect.objectContaining({
        protocol: "omega-chat-setup-bootstrap/v0",
        safety: expect.objectContaining({ writes: false, readsSecrets: false, liveNetwork: false, modelTurn: false })
      })
    });
  });

  it("emits typed JSON command errors for invalid setup modes before work starts", async () => {
    const h = createHarness();

    await h.run("/setup nope --json");
    await h.run("/onboarding nope --json");
    await h.run("/setup wizard --json");
    await h.run("/setup next later --json");
    await h.run("/setup verify --live --json");
    await h.run("/setup apply --yes --json");

    expect(h.modelCalls()).toBe(0);
    expect(h.out.text()).not.toContain("setupNext");
    expect(h.out.text()).not.toContain("setupWizard");
    expect(jsonLines(h.out.text())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/setup nope --json",
          token: "/setup",
          reason: "unknown-mode",
          args: "nope --json",
          detail: "unknown setup mode 'nope'",
          valid: expect.arrayContaining(["/setup next", "/setup wizard"]),
          examples: expect.arrayContaining(["/setup next --json", "/setup wizard"]),
          setupReference: expect.objectContaining({
            protocol: "omega-chat-setup-command-reference/v0",
            aliases: ["/onboarding", "/onboard"],
            nextEntrypoints: ["/setup next --json", "/onboarding --json", "/onboard --json"],
            modeOrder: ["status", "next", "check", "bootstrap", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"],
            aliasModeOrder: ["next", "bootstrap", "check", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"],
            valid: expect.arrayContaining(["/setup next", "/setup apply --answers <json-or-file> --yes", "/setup wizard", "/onboarding [next|bootstrap|check|questions|plan|apply|progress|smoke|verify|wizard]"]),
            examples: expect.arrayContaining(["/onboarding --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup progress --json", "/setup wizard"]),
            scriptSequence: EXPECTED_SETUP_SCRIPT_SEQUENCE,
            releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
            inventory: expect.objectContaining({
              protocol: "omega-chat-setup-inventory/v0",
              answerFilePath: ".omega/setup.answers.json"
            })
          }),
          inventory: expect.objectContaining({
            protocol: "omega-chat-setup-inventory/v0",
            canonicalCommands: expect.objectContaining({
              next: "/setup next --json",
              apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
              wizard: "/setup wizard"
            }),
            firstRunAutomation: expect.objectContaining({
              cockpit: "/now --json",
              dryRun: "/setup plan --answers .omega/setup.answers.json --json"
            }),
            safety: expect.objectContaining({
              writesByDefault: false,
              readsSecrets: false,
              liveNetworkByDefault: false,
              modelTurnByDefault: false
            })
          })
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/onboarding nope --json",
          token: "/onboarding",
          reason: "unknown-mode",
          args: "nope --json",
          detail: "unknown setup mode 'nope'",
          valid: expect.arrayContaining(["/onboarding [next|bootstrap|check|questions|plan|apply|progress|smoke|verify|wizard]"]),
          examples: expect.arrayContaining(["/onboarding --json", "/onboarding bootstrap --json", "/onboarding progress --json"])
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/setup wizard --json",
          token: "/setup",
          reason: "unsupported-json-mode",
          args: "wizard --json",
          detail: "interactive setup wizard is unavailable with --json"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/setup next later --json",
          token: "/setup",
          reason: "invalid-arguments",
          args: "next later --json",
          detail: "unexpected setup arguments"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/setup verify --live --json",
          token: "/setup",
          reason: "invalid-arguments",
          args: "verify --live --json",
          detail: "unexpected setup arguments"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/setup apply --yes --json",
          token: "/setup",
          reason: "invalid-arguments",
          args: "apply --yes --json",
          detail: "setup apply requires --answers <json-or-file>"
        })
      }
    ]);
  });

  it("uses global JSON mode and clear human messages for malformed setup commands", async () => {
    const json = createHarness({ json: true });
    await json.run("/setup unknown");

    expect(jsonLines(json.out.text())[0]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/setup unknown",
        token: "/setup",
        reason: "unknown-mode",
        args: "unknown"
      })
    });

    const human = createHarness();
    await human.run("/setup next later");

    expect(jsonLines(human.out.text())).toEqual([]);
    expect(human.out.text()).toContain("Command not run: /setup unexpected setup arguments.");
    expect(human.out.text()).toContain("Arguments: next later");
    expect(human.out.text()).toContain("Valid: /setup | /setup status | /onboarding [next|bootstrap|check|questions|plan|apply|progress|smoke|verify|wizard] | /onboard [next|bootstrap|check|questions|plan|apply|progress|smoke|verify|wizard] | /setup next | /setup check | /setup bootstrap | /setup bootstrap --write --yes");
    expect(human.out.text()).toContain("Search: /help setup");
  });
});

function setupWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "setup onboarding needs organism evidence",
      signalCount: 3,
      signals: ["setup", "onboarding", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-setup",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /setup --json before claiming setup readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked"
      }
    }
  };
}

describe("setup-required guidance for a service-account backend", () => {
  // The house model (Vertex) has no login and takes no API key — it wants a path to a Google
  // service-account JSON key file. The auth action used to offer `/login`, `omega login vertex
  // --api-key` and `omega auth login --vertex --api-key`: three dead ends in a row on the exact screen
  // a stuck first-run operator reads.
  function guidance(backend: string) {
    return buildChatSetupRequiredGuidance({
      workspaceRoot: "/repo",
      projectId: "proj",
      config: {} as ChatConfig,
      backend,
      model: backend === "vertex" ? "gemini-3.5-flash" : "openai/gpt-oss-20b",
      hasMcpServers: false,
      preactionDeny: false,
      cause: "startup-auth-failure",
      providerReady: false
    });
  }

  it("names the service-account key file and offers no api-key or login command", () => {
    const auth = guidance("vertex").actions.auth;
    expect(auth.detail).toContain("Google service-account key file");
    expect(auth.detail).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(auth.alternatives.join(" | ")).toContain("point GOOGLE_APPLICATION_CREDENTIALS at your Google service-account JSON key file");
    expect(auth.alternatives.join(" | ")).toContain("gcloud iam service-accounts keys create");
    expect(auth.alternatives.join(" | ")).not.toContain("--api-key");
    expect(auth.command).not.toBe("/login --json");
  });

  it("leaves an api-key backend's auth action exactly as it was", () => {
    const auth = guidance("groq").actions.auth;
    expect(auth.command).toBe("/login --json");
    expect(auth.alternatives).toContain("omega login groq --api-key");
    expect(auth.detail).toContain("credential required for groq");
  });
});
