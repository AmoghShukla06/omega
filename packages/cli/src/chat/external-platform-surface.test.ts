import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { CHAT_COMMAND_PALETTE } from "./command-palette.js";
import { createExternalPlatformSlashCommands } from "./external-platform-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

function createSurface(
  globalJson = false,
  workflowReceipt?: ChatWorkflowTurnReceipt,
  options: {
    readonly workspaceRoot?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly startDeepResearchTask?: (question: string, json: boolean) => Promise<void>;
  } = {}
) {
  const out = capture();
  const registry = new ChatSlashRegistry<undefined>();
  registry.registerAll(createExternalPlatformSlashCommands<undefined>({
    io: { stdout: out.stdout, ...(options.env !== undefined ? { env: options.env } : {}) },
    json: globalJson,
    workspaceRoot: options.workspaceRoot ?? "/workspace",
    sessionId: "session-a",
    projectId: "project-a",
    getModel: () => "fixture-model",
    getProviderId: () => "fixture-provider",
    getLastWorkflowReceipt: () => workflowReceipt,
    ...(options.startDeepResearchTask !== undefined ? { startDeepResearchTask: options.startDeepResearchTask } : {})
  }));
  return { out, registry };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

async function oneExternalPlatformReceipt(line: string): Promise<Record<string, unknown>> {
  const surface = createSurface();

  await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);

  const lines = jsonLines(surface.out.text());
  expect(lines).toHaveLength(1);
  expect(lines[0]).toEqual({ externalPlatform: expect.any(Object) });
  return (lines[0] as { readonly externalPlatform: Record<string, unknown> }).externalPlatform;
}

async function oneExternalPlatformInventory(line: string): Promise<Record<string, unknown>> {
  const surface = createSurface();

  await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);

  const lines = jsonLines(surface.out.text());
  expect(lines).toHaveLength(1);
  expect(lines[0]).toEqual({ externalPlatformInventory: expect.any(Object) });
  return (lines[0] as { readonly externalPlatformInventory: Record<string, unknown> }).externalPlatformInventory;
}

async function oneExternalPlatformParity(line: string): Promise<Record<string, unknown>> {
  const surface = createSurface();

  await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);

  const lines = jsonLines(surface.out.text());
  expect(lines).toHaveLength(1);
  expect(lines[0]).toEqual({ externalPlatformParity: expect.any(Object) });
  return (lines[0] as { readonly externalPlatformParity: Record<string, unknown> }).externalPlatformParity;
}

function stableSharedReceipt(receipt: Record<string, unknown>): Record<string, unknown> {
  const { generatedAt: _generatedAt, invokedAs: _invokedAs, ...stable } = receipt;
  return stable;
}

function expectSafeBoundary(receipt: Record<string, unknown>): void {
  expect(receipt.boundary).toEqual({
    modelTurn: false,
    runsShell: false,
    network: false,
    browserLaunch: false,
    readsSecrets: false,
    writes: false,
    startsServer: false
  });
}

describe("external platform slash commands", () => {
  it("emits a whole-surface platform compatibility inventory", async () => {
    const inventory = await oneExternalPlatformInventory("/platforms --json") as {
      protocol: string;
      mode: string;
      status: string;
      summary: {
        commands: number;
        visible: number;
        aliases: number;
        compatibilityOnlyHidden: number;
        capabilities: Array<{ id: string; count: number }>;
      };
      commands: Array<{
        command: string;
        aliases: string[];
        category: string;
        inventoryOnly: boolean;
        requiresHostedBackend: boolean;
        backend: { requiresHostedBackend: boolean; status: string; defaultAction: string; hiddenFromDefaultOutput: boolean };
        localAction: { kind: string; command: string; template: string; executesInReceipt: boolean };
        capability: { status: string; localAlternatives: string[]; externalActions: string[] };
      }>;
      parityCoverage: {
        protocol: string;
        mode: string;
        source: { id: string; url: string; retrievedAt: string };
        sources: Array<{ id: string; label: string; url: string; retrievedAt: string; proves: string[] }>;
        terminalUxParity: {
          protocol: string;
          status: string;
          rows: Array<{ id: string; status: string; sourceIds: string[]; omegaCommands: string[]; evidence: string }>;
          next: string[];
        };
        nativeCommandProof: {
          protocol: string;
          status: string;
          expected: number;
          registered: number;
          missing: number;
          missingCommands: string[];
          rows: Array<{ externalCommand: string; omegaCommand: string; commandToken: string; status: string }>;
          source: string;
          safety: Record<string, boolean>;
        };
        nativeAliasProof: {
          protocol: string;
          status: string;
          count: number;
          rows: Array<{ externalCommand: string; omegaCommand: string; proofCommand: string; status: string; evidence: string }>;
          excludedCompatibilityAliases: string[];
          safety: Record<string, boolean>;
        };
        status: string;
        total: number;
        covered: number;
        missing: number;
        counts: Record<string, number>;
        compatibilityOnlyHidden: number;
        rows: Array<{ externalCommand: string; omegaCommand: string; coverage: string; note: string; backend: { requiresHostedBackend: boolean; status: string } }>;
        safety: { noRuntimeFetch: boolean; noModelTurn: boolean; noNetwork: boolean; noWrites: boolean };
      };
      safety: { noModelTurn: boolean; noShell: boolean; noNetwork: boolean; noWrites: boolean };
    };

    expect(inventory.protocol).toBe("omega-chat-external-platform-inventory/v0");
    expect(inventory.mode).toBe("local-terminal-receipt-only");
    expect(inventory.status).toBe("complete");
    expect(inventory.summary.commands).toBeGreaterThan(30);
    expect(inventory.summary.visible).toBe(inventory.summary.commands);
    expect(inventory.summary.compatibilityOnlyHidden).toBeGreaterThan(5);
    expect(inventory.summary.aliases).toBeGreaterThanOrEqual(5);
    expect(inventory.summary.capabilities).toEqual(expect.arrayContaining([
      { id: "local-alternative-available", count: expect.any(Number) },
      { id: "external-action-required", count: expect.any(Number) },
      { id: "workflow-equivalent-available", count: expect.any(Number) }
    ]));
    expect(inventory.parityCoverage).toEqual(expect.objectContaining({
      protocol: "omega-chat-external-platform-command-parity/v0",
      mode: "local-terminal-receipt-only",
      source: expect.objectContaining({
        id: "claude-code-commands",
        url: "https://code.claude.com/docs/en/commands",
        retrievedAt: "2026-06-21"
      }),
      // Guidance-only and not-available rows are missing, so the count is partial.
      status: "partial",
      missing: expect.any(Number)
    }));
    expect(inventory.parityCoverage.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "claude-code-sdk-slash-commands",
        url: "https://code.claude.com/docs/en/agent-sdk/slash-commands",
        retrievedAt: "2026-06-22"
      }),
      expect.objectContaining({
        id: "codex-cli-slash-commands",
        url: "https://developers.openai.com/codex/cli/slash-commands",
        retrievedAt: "2026-06-22"
      })
    ]));
    expect(inventory.parityCoverage.terminalUxParity).toEqual(expect.objectContaining({
      protocol: "omega-chat-external-platform-terminal-ux-parity/v0",
      status: "covered",
      next: expect.arrayContaining(["/commands --json", "/queue --json", "/compact"])
    }));
    expect(inventory.parityCoverage.terminalUxParity.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "queued-slash-commands",
        sourceIds: ["codex-cli-slash-commands"],
        omegaCommands: expect.arrayContaining(["/queue --json", "/activity --json", "/actions --json"])
      }),
      expect.objectContaining({
        id: "safe-backend-boundary",
        omegaCommands: expect.arrayContaining(["/platforms --include-compat --json", "/handoff --json"])
      })
    ]));
    expect(inventory.parityCoverage.nativeCommandProof).toEqual(expect.objectContaining({
      protocol: "omega-chat-external-platform-native-command-proof/v0",
      status: "covered",
      expected: expect.any(Number),
      registered: expect.any(Number),
      missing: 0,
      missingCommands: [],
      source: "CHAT_COMMAND_PALETTE",
      rows: expect.arrayContaining([
        expect.objectContaining({ externalCommand: "/agent", commandToken: "/agent", status: "registered" }),
        expect.objectContaining({ externalCommand: "/doctor", commandToken: "/doctor", status: "registered" }),
        expect.objectContaining({ externalCommand: "/usage", commandToken: "/usage", status: "registered" }),
        expect.objectContaining({ externalCommand: "/workflows", commandToken: "/workflows", status: "registered" })
      ]),
      safety: {
        commandOnly: true,
        noModelTurn: true,
        noShell: true,
        noNetwork: true,
        noWrites: true
      }
    }));
    // TUI-B09: 60 since six retired continuation and onboarding stubs stopped counting as native.
    expect(inventory.parityCoverage.nativeCommandProof.expected).toBeGreaterThan(59);
    expect(inventory.parityCoverage.nativeCommandProof.registered).toBe(inventory.parityCoverage.nativeCommandProof.expected);
    expect(inventory.parityCoverage.nativeAliasProof).toEqual(expect.objectContaining({
      protocol: "omega-chat-external-platform-native-alias-proof/v0",
      status: "covered",
      count: 4,
      excludedCompatibilityAliases: [],
      rows: expect.arrayContaining([
        expect.objectContaining({ externalCommand: "/add-dir", omegaCommand: "/sandbox-add-read-dir <path>", proofCommand: "/add-dir <path> --json" }),
        expect.objectContaining({ externalCommand: "/memories", omegaCommand: "/memory --json", proofCommand: "/memories --json" }),
        expect.objectContaining({ externalCommand: "/rename", omegaCommand: "/title <title|clear>", proofCommand: "/rename <title> --json" }),
        expect.objectContaining({ externalCommand: "/stats", omegaCommand: "/usage --json", proofCommand: "/stats --json" })
      ])
    }));
    expect(inventory.parityCoverage.total).toBeGreaterThan(80);
    expect(inventory.parityCoverage.missing).toBeGreaterThan(0);
    expect(inventory.parityCoverage.covered).toBe(inventory.parityCoverage.total - inventory.parityCoverage.missing - 2);
    expect(inventory.parityCoverage.compatibilityOnlyHidden).toBeGreaterThan(5);
    expect(inventory.parityCoverage.counts.native).toBeGreaterThan(35);
    expect(inventory.parityCoverage.counts.posture).toBeGreaterThan(25);
    expect(inventory.parityCoverage.counts["workflow-equivalent"]).toBe(2);
    expect(inventory.parityCoverage.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        externalCommand: "/add-dir",
        omegaCommand: "/sandbox-add-read-dir <path>",
        coverage: "native-alias"
      }),
      expect.objectContaining({
        externalCommand: "/agent",
        omegaCommand: "/agent [main|researcher|coder]",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/apps",
        omegaCommand: "/apps --json",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/approve",
        omegaCommand: "/approve <command-prefix>",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/archive",
        omegaCommand: "/archive [--json]",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/delete",
        omegaCommand: "/delete confirm [--json]",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/effort",
        omegaCommand: "/effort [low|medium|high|xhigh|max]",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/fast",
        omegaCommand: "/fast [on|off|status]",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/import",
        omegaCommand: "/import <path|status|claude|codex|agents>",
        coverage: "native",
        note: expect.stringContaining("/import claude")
      }),
      expect.objectContaining({
        externalCommand: "/keymap",
        omegaCommand: "/keymap default|vim",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/memories",
        omegaCommand: "/memory --json",
        coverage: "native-alias"
      }),
      expect.objectContaining({
        externalCommand: "/plugins",
        omegaCommand: "/plugins --json",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/sandbox-add-read-dir",
        omegaCommand: "/sandbox-add-read-dir <path>",
        coverage: "native"
      }),
      expect.objectContaining({
        externalCommand: "/stats",
        omegaCommand: "/usage --json",
        coverage: "native-alias"
      }),
      expect.objectContaining({
        externalCommand: "/rename",
        omegaCommand: "/title <title|clear>",
        coverage: "native-alias"
      }),
      expect.objectContaining({
        externalCommand: "/chrome",
        omegaCommand: "/chrome",
        coverage: "posture"
      }),
      expect.objectContaining({
        externalCommand: "/background",
        omegaCommand: "/background [researcher|coder] <task>",
        coverage: "workflow-equivalent"
      }),
      expect.objectContaining({
        externalCommand: "/verify",
        omegaCommand: "/verify <target>",
        coverage: "native"
      })
    ]));
    expect(inventory.parityCoverage.rows).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ externalCommand: "/install-slack-app" }),
      expect.objectContaining({ externalCommand: "/ultraplan" })
    ]));
    expect(inventory.parityCoverage.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        externalCommand: "/deep-research",
        omegaCommand: "/deep-research <question>",
        coverage: "workflow-equivalent"
      })
    ]));
    expect(inventory.parityCoverage.safety).toEqual({
      noRuntimeFetch: true,
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noWrites: true
    });
    expect(inventory.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: "/verify",
        category: "cloud-workflow",
        backend: {
          requiresHostedBackend: false,
          status: "not-required",
          defaultAction: "local-terminal-receipt",
          hiddenFromDefaultOutput: false
        },
        localAction: expect.objectContaining({
          kind: "slash-command",
          command: "/verify <target> --json",
          template: "/verify <target> --json",
          executesInReceipt: false
        }),
        capability: expect.objectContaining({
          status: "workflow-equivalent-available",
          localAlternatives: expect.arrayContaining(["/verify <target> --json", "/setup verify --json", "/release --json"])
        })
      }),
      expect.objectContaining({
        command: "/chrome",
        category: "integration",
        capability: expect.objectContaining({
          status: "external-action-required",
          externalActions: expect.arrayContaining(["configure browser integration from the host app or extension settings"])
        })
      }),
      expect.objectContaining({
        command: "/heapdump",
        category: "terminal",
        capability: expect.objectContaining({
          status: "local-alternative-available",
          localAlternatives: expect.arrayContaining(["/doctor --json", "/usage --json"])
        })
      })
    ]));
    expect(inventory.commands).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/autofix-pr" }),
      expect.objectContaining({ command: "/loop" }),
      expect.objectContaining({ command: "/ultraplan" }),
      expect.objectContaining({ command: "/cloud" }),
      expect.objectContaining({ command: "/deep-research" })
    ]));
    const profile = inventory.commands.find((command) => command.command === "/profile");
    expect(profile).toEqual(expect.objectContaining({
      command: "/profile",
      category: "terminal",
      localAction: expect.objectContaining({
        kind: "slash-command",
        command: "/config --json",
        template: "/config --json",
        executesInReceipt: false
      }),
      capability: expect.objectContaining({
        localAlternatives: expect.arrayContaining(["/config --json", "/settings --json", "/handoff --json"])
      })
    }));
    expect(JSON.stringify(profile)).not.toContain("omega chat --profile");
    const mention = inventory.commands.find((command) => command.command === "/mention");
    expect(mention).toEqual(expect.objectContaining({
      command: "/mention",
      category: "terminal",
      localAction: expect.objectContaining({
        kind: "slash-command",
        command: "/mention <path>",
        template: "/mention <path>",
        executesInReceipt: false
      }),
      capability: expect.objectContaining({
        localAlternatives: expect.arrayContaining(["/mention <path>", "@<path>", "/read-only <path>"])
      })
    }));
    expect(inventory.safety).toEqual(expect.objectContaining({
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noWrites: true
    }));
  });

  it("hides hosted-backend compatibility commands by default but allows explicit compatibility lookup", async () => {
    const defaultInventory = await oneExternalPlatformInventory("/platforms --status external-action-required --json") as {
      summary: { compatibilityOnlyHidden: number };
      filters: { capabilityStatus: string };
      commands: Array<{ command: string; requiresHostedBackend: boolean; inventoryOnly: boolean }>;
    };
    expect(defaultInventory.filters).toEqual({ capabilityStatus: "external-action-required" });
    expect(defaultInventory.summary.compatibilityOnlyHidden).toBeGreaterThan(5);
    expect(defaultInventory.commands.every((command) => !(command.inventoryOnly && command.requiresHostedBackend))).toBe(true);
    expect(defaultInventory.commands).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/ultraplan" }),
      expect.objectContaining({ command: "/autofix-pr" }),
      expect.objectContaining({ command: "/cloud" })
    ]));

    const compatInventory = await oneExternalPlatformInventory("/platforms --include-compat --status external-action-required --json") as {
      summary: { compatibilityOnlyHidden: number };
      filters: { capabilityStatus: string; includeCompatibility: true };
      commands: Array<{
        command: string;
        requiresHostedBackend: boolean;
        inventoryOnly: boolean;
        backend: { requiresHostedBackend: boolean; status: string; defaultAction: string; hiddenFromDefaultOutput: boolean };
        capability: { status: string };
      }>;
    };
    expect(compatInventory.filters).toEqual({
      capabilityStatus: "external-action-required",
      includeCompatibility: true
    });
    expect(compatInventory.summary.compatibilityOnlyHidden).toBe(0);
    expect(compatInventory.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: "/ultraplan",
        inventoryOnly: true,
        requiresHostedBackend: true,
        backend: {
          requiresHostedBackend: true,
          status: "not-available",
          defaultAction: "none",
          hiddenFromDefaultOutput: true
        }
      }),
      expect.objectContaining({ command: "/autofix-pr", inventoryOnly: true, requiresHostedBackend: true, backend: expect.objectContaining({ status: "not-available", defaultAction: "none" }) }),
      expect.objectContaining({ command: "/cloud", inventoryOnly: true, requiresHostedBackend: true, backend: expect.objectContaining({ status: "not-available", defaultAction: "none" }) })
    ]));
    expect(compatInventory.commands.every((command) => command.capability.status === "external-action-required")).toBe(true);
  });

  it("prints local actions in the human platform inventory", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/platforms --category cloud-workflow", undefined)).resolves.toBe(true);

    expect(surface.out.text()).toContain("platform compatibility inventory (filtered):");
    expect(surface.out.text()).toContain("mode        : local-terminal-receipt-only");
    expect(surface.out.text()).toContain("parity      : Claude Code Commands");
    expect(surface.out.text()).toContain("sources     : Claude Code Commands, Claude Code SDK Slash Commands, Codex CLI Slash Commands");
    expect(surface.out.text()).toContain("ux parity   : covered");
    expect(surface.out.text()).toMatch(/missing=\d+ \(\d+ guidance-only, \d+ not available in this release\)/);
    expect(surface.out.text()).toContain("backend     : hosted/cloud features are not available in this release");
    expect(surface.out.text()).toContain("/verify");
    expect(surface.out.text()).toContain("action /verify <target> --json");
    expect(surface.out.text()).toContain("native-inventory-only");
    expect(surface.out.text()).toContain("compatibility hidden=");
    expect(surface.out.text()).not.toContain("/autofix-pr");
    expect(surface.out.text()).not.toContain("not-available/backend-unavailable/not-registered");
    expect(surface.out.text()).not.toContain("workflow /pr-comments --json -> /code-review <prompt>");
    expect(surface.out.text()).toContain("boundary    : no model turn | no shell | no network");

    const compat = createSurface();
    await expect(compat.registry.dispatch("/platforms --include-compat --category cloud-workflow", undefined)).resolves.toBe(true);
    expect(compat.out.text()).toContain("/autofix-pr");
    expect(compat.out.text()).toContain("not-available/backend-unavailable/not-registered");
  });

  it("emits focused command-parity receipts with query and coverage filters", async () => {
    const full = await oneExternalPlatformParity("/platforms --parity --json") as {
      protocol: string;
      mode: string;
      status: string;
      total: number;
      visible: number;
      covered: number;
      missing: number;
      filters: Record<string, never>;
      compatibilityOnlyHidden: number;
      sources: Array<{ id: string; label: string; url: string; retrievedAt: string; proves: string[] }>;
      terminalUxParity: {
        protocol: string;
        status: string;
        rows: Array<{ id: string; status: string; sourceIds: string[]; omegaCommands: string[]; evidence: string }>;
        next: string[];
      };
      nativeCommandProof: {
        protocol: string;
        status: string;
        expected: number;
        registered: number;
        missing: number;
        missingCommands: string[];
        rows: Array<{ externalCommand: string; omegaCommand: string; commandToken: string; status: string }>;
        source: string;
        safety: Record<string, boolean>;
      };
      nativeAliasProof: {
        protocol: string;
        status: string;
        count: number;
        rows: Array<{ externalCommand: string; omegaCommand: string; proofCommand: string; status: string; evidence: string }>;
        excludedCompatibilityAliases: string[];
        safety: Record<string, boolean>;
      };
      counts: Record<string, number>;
      visibleCounts: Record<string, number>;
      rows: Array<{ externalCommand: string; omegaCommand: string; coverage: string; note: string; backend: { requiresHostedBackend: boolean; status: string; defaultAction: string; hiddenFromDefaultOutput: boolean } }>;
      safety: { noRuntimeFetch: boolean; noModelTurn: boolean; noShell: boolean; noNetwork: boolean; noWrites: boolean };
    };
    expect(full.protocol).toBe("omega-chat-external-platform-command-parity/v0");
    expect(full.mode).toBe("local-terminal-receipt-only");
    expect(full.status).toBe("partial");
    expect(full.visible).toBeLessThan(full.total);
    expect(full.missing).toBeGreaterThan(0);
    expect(full.covered).toBe(full.total - full.missing - 2);
    expect(full.filters).toEqual({});
    expect(full.compatibilityOnlyHidden).toBeGreaterThan(5);
    expect(full.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "claude-code-commands", retrievedAt: "2026-06-22" }),
      expect.objectContaining({ id: "claude-code-sdk-slash-commands", retrievedAt: "2026-06-22" }),
      expect.objectContaining({ id: "codex-cli-slash-commands", retrievedAt: "2026-06-22" })
    ]));
    expect(full.terminalUxParity.protocol).toBe("omega-chat-external-platform-terminal-ux-parity/v0");
    expect(full.terminalUxParity.status).toBe("covered");
    expect(full.terminalUxParity.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "slash-discovery",
        sourceIds: expect.arrayContaining(["claude-code-commands", "codex-cli-slash-commands"]),
        omegaCommands: expect.arrayContaining(["/help", "/commands --json", "/quickstart", "/home"])
      }),
      expect.objectContaining({
        id: "model-permission-controls",
        omegaCommands: expect.arrayContaining(["/model [name]", "/permissions --json", "/approve <command-prefix>"])
      })
    ]));
    expect(full.nativeCommandProof).toMatchObject({
      protocol: "omega-chat-external-platform-native-command-proof/v0",
      status: "covered",
      expected: expect.any(Number),
      registered: expect.any(Number),
      missing: 0,
      missingCommands: [],
      source: "CHAT_COMMAND_PALETTE",
      safety: {
        commandOnly: true,
        noModelTurn: true,
        noShell: true,
        noNetwork: true,
        noWrites: true
      }
    });
    // TUI-B09: 60 since six retired continuation and onboarding stubs stopped counting as native.
    expect(full.nativeCommandProof.expected).toBeGreaterThan(59);
    expect(full.nativeCommandProof.registered).toBe(full.nativeCommandProof.expected);
    expect(full.nativeCommandProof.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ externalCommand: "/agent", commandToken: "/agent", status: "registered" }),
      expect.objectContaining({ externalCommand: "/doctor", commandToken: "/doctor", status: "registered" }),
      expect.objectContaining({ externalCommand: "/usage", commandToken: "/usage", status: "registered" }),
      expect.objectContaining({ externalCommand: "/workflows", commandToken: "/workflows", status: "registered" })
    ]));
    expect(full.nativeAliasProof).toMatchObject({
      protocol: "omega-chat-external-platform-native-alias-proof/v0",
      status: "covered",
      count: 4,
      safety: {
        commandOnly: true,
        noModelTurn: true,
        noShell: true,
        noNetwork: true,
        noWrites: true,
        hostedBackendHidden: true
      }
    });
    expect(full.rows).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ externalCommand: "/install-slack-app" }),
      expect.objectContaining({ externalCommand: "/ultraplan" }),
      expect.objectContaining({ externalCommand: "/autofix-pr" })
    ]));
    expect(full.rows.find((row) => row.externalCommand === "/import")).toEqual(expect.objectContaining({
      omegaCommand: "/import <path|status|claude|codex|agents>",
      note: expect.stringContaining("/import codex"),
      backend: {
        requiresHostedBackend: false,
        status: "not-required",
        defaultAction: "local-terminal-receipt",
        hiddenFromDefaultOutput: false
      }
    }));
    expect(full.safety).toEqual({
      noRuntimeFetch: true,
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noWrites: true
    });

    const aliasOnly = await oneExternalPlatformParity("/platforms --coverage native-alias --json") as {
      total: number;
      visible: number;
      filters: { coverage: string };
      rows: Array<{ externalCommand: string; omegaCommand: string; coverage: string }>;
      visibleCounts: Record<string, number>;
    };
    expect(aliasOnly.filters).toEqual({ coverage: "native-alias" });
    expect(aliasOnly.visible).toBe(4);
    expect(aliasOnly.visible).toBeLessThan(aliasOnly.total);
    expect(aliasOnly.visibleCounts["native-alias"]).toBe(4);
    expect(aliasOnly.rows).toEqual([
      expect.objectContaining({ externalCommand: "/add-dir", omegaCommand: "/sandbox-add-read-dir <path>", coverage: "native-alias" }),
      expect.objectContaining({ externalCommand: "/memories", omegaCommand: "/memory --json", coverage: "native-alias" }),
      expect.objectContaining({ externalCommand: "/rename", omegaCommand: "/title <title|clear>", coverage: "native-alias" }),
      expect.objectContaining({ externalCommand: "/stats", omegaCommand: "/usage --json", coverage: "native-alias" })
    ]);

    const compatAliasOnly = await oneExternalPlatformParity("/platforms --include-compat --coverage native-alias --json") as {
      filters: { coverage: string; includeCompatibility: true };
      rows: Array<{ externalCommand: string; omegaCommand: string; coverage: string }>;
      compatibilityOnlyHidden: number;
    };
    expect(compatAliasOnly.filters).toEqual({ coverage: "native-alias", includeCompatibility: true });
    expect(compatAliasOnly.compatibilityOnlyHidden).toBe(0);
    // /install-slack-app is not available in this release, so it is no longer a native alias.
    expect(compatAliasOnly.rows.map((row) => row.externalCommand)).toEqual(["/add-dir", "/memories", "/rename", "/stats"]);

    const workflowOnly = await oneExternalPlatformParity("/platforms --coverage workflow-equivalent --json") as {
      visible: number;
      filters: { coverage: string };
      rows: Array<{ externalCommand: string; omegaCommand: string; coverage: string }>;
      visibleCounts: Record<string, number>;
    };
    expect(workflowOnly.filters).toEqual({ coverage: "workflow-equivalent" });
    expect(workflowOnly.visible).toBe(2);
    expect(workflowOnly.visibleCounts["workflow-equivalent"]).toBe(workflowOnly.visible);
    expect(workflowOnly.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ externalCommand: "/background", omegaCommand: "/background [researcher|coder] <task>", coverage: "workflow-equivalent" }),
      expect.objectContaining({ externalCommand: "/deep-research", omegaCommand: "/deep-research <question>", coverage: "workflow-equivalent" })
    ]));
    expect(workflowOnly.rows).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ externalCommand: "/chrome" }),
      expect.objectContaining({ externalCommand: "/ultraplan" }),
      expect.objectContaining({ externalCommand: "/autofix-pr" })
    ]));

    const compatUltraplan = await oneExternalPlatformParity("/platforms --include-compat --parity ultraplan --json") as {
      filters: { query: string; includeCompatibility: true };
      compatibilityOnlyHidden: number;
      rows: Array<{ externalCommand: string; omegaCommand: string; coverage: string; note: string; backend: { requiresHostedBackend: boolean; status: string; defaultAction: string; hiddenFromDefaultOutput: boolean } }>;
    };
    expect(compatUltraplan.filters).toEqual({ query: "ultraplan", includeCompatibility: true });
    expect(compatUltraplan.compatibilityOnlyHidden).toBe(0);
    expect(compatUltraplan.rows).toEqual([
      expect.objectContaining({
        externalCommand: "/ultraplan",
        omegaCommand: "/plan <goal> | /architect <problem>",
        coverage: "posture",
        note: expect.stringContaining("does not surface /ultraplan as a default action"),
        backend: {
          requiresHostedBackend: true,
          status: "not-available",
          defaultAction: "none",
          hiddenFromDefaultOutput: true
        }
      })
    ]);
    expect(JSON.stringify(compatUltraplan.rows)).not.toContain("\"omegaCommand\":\"/ultraplan");

    const chrome = await oneExternalPlatformParity("/platforms --parity chrome --json") as {
      visible: number;
      filters: { query: string };
      rows: Array<{ externalCommand: string; omegaCommand: string; coverage: string }>;
    };
    expect(chrome.filters).toEqual({ query: "chrome" });
    expect(chrome.visible).toBe(1);
    expect(chrome.rows).toEqual([
      expect.objectContaining({ externalCommand: "/chrome", omegaCommand: "/chrome", coverage: "posture" })
    ]);
  });

  it("marks explicit backend parity lookups as not available in this release in human output", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/platforms --parity --include-compat ultraplan", undefined)).resolves.toBe(true);

    expect(surface.out.text()).toContain("platform command parity (filtered):");
    expect(surface.out.text()).toContain("mode        : local-terminal-receipt-only");
    expect(surface.out.text()).toContain("sources     : Claude Code Commands, Claude Code SDK Slash Commands, Codex CLI Slash Commands");
    expect(surface.out.text()).toContain("ux parity   : covered");
    expect(surface.out.text()).toContain("queued-slash-commands");
    expect(surface.out.text()).toContain("backend     : hosted/cloud features are not available in this release");
    expect(surface.out.text()).toContain("/ultraplan");
    expect(surface.out.text()).toContain("/plan <goal> | /architect <problem>");
    expect(surface.out.text()).toContain("not-available/backend-unavailable");
    expect(surface.out.text()).not.toMatch(/coming soon|coming-soon/u);
    expect(surface.out.text()).not.toContain("-> /ultraplan <prompt>");
    expect(surface.out.text()).toContain("boundary    : no runtime fetch | no model turn | no shell | no network | no writes");
  });

  it("filters platform inventory by aliases, category, and capability status", async () => {
    const aliasInventory = await oneExternalPlatformInventory("/compat proactive --json") as {
      filters: { query: string };
      commands: Array<{ command: string; aliases: string[] }>;
    };
    expect(aliasInventory.filters).toEqual({ query: "proactive" });
    expect(aliasInventory.commands).toEqual([
      expect.objectContaining({ command: "/loop", aliases: ["/proactive"] })
    ]);

    const workflowFiltered = await oneExternalPlatformInventory("/platforms --status workflow-equivalent-available --json") as {
      status: string;
      filters: { capabilityStatus: string };
      commands: Array<{ command: string; category: string; inventoryOnly: boolean; capability: { status: string }; workflowPlan?: { protocol: string; handoffCommands: string[] } }>;
    };
    expect(workflowFiltered.status).toBe("filtered");
    expect(workflowFiltered.filters).toEqual({ capabilityStatus: "workflow-equivalent-available" });
    expect(workflowFiltered.commands.length).toBeGreaterThanOrEqual(2);
    expect(workflowFiltered.commands).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/ultraplan" }),
      expect.objectContaining({ command: "/autofix-pr" }),
      expect.objectContaining({ command: "/cloud" })
    ]));
    for (const command of workflowFiltered.commands) {
      expect(command.category).toBe("cloud-workflow");
      expect(command.capability.status).toBe("workflow-equivalent-available");
      expect(command.workflowPlan).toEqual(expect.objectContaining({
        protocol: "omega-chat-external-platform-workflow-plan/v0",
        handoffCommands: ["/handoff --json", "/copy-context --json", "/sessions --json"]
      }));
    }

    const filtered = await oneExternalPlatformInventory("/parity --category integration --status external-action-required --json") as {
      status: string;
      filters: { category: string; capabilityStatus: string };
      commands: Array<{ command: string; category: string; capability: { status: string } }>;
    };
    expect(filtered.status).toBe("filtered");
    expect(filtered.filters).toEqual({
      category: "integration",
      capabilityStatus: "external-action-required"
    });
    expect(filtered.commands.length).toBeGreaterThan(5);
    for (const command of filtered.commands) {
      expect(command.category).toBe("integration");
      expect(command.capability.status).toBe("external-action-required");
    }
  });

  it("rejects invalid platform inventory filters as typed command errors", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/platforms --category unknown --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/platforms --status launched --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/platforms --coverage unknown --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/platforms --live --json", undefined)).resolves.toBe(true);

    expect(surface.out.text()).not.toContain("omega-chat-external-platform-inventory/v0");
    expect(jsonLines(surface.out.text())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          token: "/platforms",
          reason: "invalid-arguments",
          flag: "--category",
          value: "unknown"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          token: "/platforms",
          reason: "invalid-arguments",
          flag: "--status",
          value: "launched"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          token: "/platforms",
          reason: "invalid-arguments",
          flag: "--coverage",
          value: "unknown"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          token: "/platforms",
          reason: "invalid-arguments",
          flag: "--live"
        })
      }
    ]);
  });

  it("threads latest workflow cockpit evidence through platform receipts and errors", async () => {
    const surface = createSurface(false, externalPlatformWorkflowReceipt());

    await expect(surface.registry.dispatch("/platforms --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/platforms --parity --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/chrome --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/platforms --status launched --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/desktop extra --json", undefined)).resolves.toBe(true);

    const lines = jsonLines(surface.out.text()) as Array<{
      readonly externalPlatformInventory?: { readonly workflow?: { readonly summary: string; readonly blocker?: string; readonly last: { readonly available: boolean } } };
      readonly externalPlatformParity?: { readonly workflow?: { readonly summary: string; readonly blocker?: string; readonly last: { readonly available: boolean } } };
      readonly externalPlatform?: { readonly workflow?: { readonly summary: string; readonly blocker?: string; readonly last: { readonly available: boolean } }; readonly boundary: { readonly modelTurn: boolean; readonly runsShell: boolean; readonly network: boolean } };
      readonly commandError?: { readonly workflow?: { readonly summary: string; readonly blocker?: string; readonly last: { readonly available: boolean } } };
    }>;
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /platforms --json before claiming external-platform parity readiness.",
      blocker: "needs setup: next action Inspect /platforms --json before claiming external-platform parity readiness.",
      last: { available: true }
    };
    expect(lines[0]!.externalPlatformInventory?.workflow).toMatchObject(expectedWorkflow);
    expect(lines[1]!.externalPlatformParity?.workflow).toMatchObject(expectedWorkflow);
    expect(lines[2]!.externalPlatform?.workflow).toMatchObject(expectedWorkflow);
    expect(lines[2]!.externalPlatform?.boundary).toMatchObject({
      modelTurn: false,
      runsShell: false,
      network: false
    });
    expect(lines[3]!.commandError?.workflow).toMatchObject(expectedWorkflow);
    expect(lines[4]!.commandError?.workflow).toMatchObject(expectedWorkflow);

    const human = createSurface(false, externalPlatformWorkflowReceipt());
    await expect(human.registry.dispatch("/platforms", undefined)).resolves.toBe(true);
    await expect(human.registry.dispatch("/chrome", undefined)).resolves.toBe(true);
    await expect(human.registry.dispatch("/platforms --status launched", undefined)).resolves.toBe(true);
    expect(human.out.text()).toContain("workflow    : needs setup: next action Inspect /platforms --json before claiming external-platform parity readiness.");
    expect(human.out.text()).toContain("Workflow: needs setup: next action Inspect /platforms --json before claiming external-platform parity readiness.");
  });

  it("shares canonical chat-only receipts across platform posture aliases", async () => {
    for (const group of [
      { command: "/desktop", aliases: ["/app"], lines: ["/desktop --json", "/app --json"] },
      { command: "/remote-control", aliases: ["/rc"], lines: ["/remote-control --json", "/rc --json"] },
      { command: "/mobile", aliases: ["/ios", "/android"], lines: ["/mobile --json", "/ios --json", "/android --json"] }
    ]) {
      const receipts: Record<string, unknown>[] = [];
      for (const line of group.lines) {
        const receipt = await oneExternalPlatformReceipt(line);
        expect(receipt).toEqual(expect.objectContaining({
          protocol: "omega-chat-external-platform/v0",
          command: group.command,
          aliases: group.aliases,
          status: "guidance-only",
          requestedArgs: []
        }));
        expect(receipt.invokedAs).toBe(line.split(/\s+/, 1)[0]);
        expectSafeBoundary(receipt);
        receipts.push(receipt);
      }

      for (const receipt of receipts.slice(1)) {
        expect(stableSharedReceipt(receipt)).toEqual(stableSharedReceipt(receipts[0]!));
      }
    }
  });

  it("routes platform continuation aliases as guidance-only receipts", async () => {
    for (const { line, command, invokedAs, aliases } of [
      { line: "/desktop --json", command: "/desktop", invokedAs: "/desktop", aliases: ["/app"] },
      { line: "/app --json", command: "/desktop", invokedAs: "/app", aliases: ["/app"] },
      { line: "/remote-control --json", command: "/remote-control", invokedAs: "/remote-control", aliases: ["/rc"] },
      { line: "/rc --json", command: "/remote-control", invokedAs: "/rc", aliases: ["/rc"] },
      { line: "/mobile --json", command: "/mobile", invokedAs: "/mobile", aliases: ["/ios", "/android"] },
      { line: "/ios --json", command: "/mobile", invokedAs: "/ios", aliases: ["/ios", "/android"] },
      { line: "/android --json", command: "/mobile", invokedAs: "/android", aliases: ["/ios", "/android"] }
    ]) {
      const surface = createSurface();

      await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);

      expect(jsonLines(surface.out.text())[0]).toEqual({
        externalPlatform: expect.objectContaining({
          protocol: "omega-chat-external-platform/v0",
          command,
          invokedAs,
          aliases,
          status: "guidance-only",
          session: { id: "session-a", project: "project-a", workspace: "/workspace" },
          runtime: { model: "fixture-model", provider: "fixture-provider" },
          boundary: {
            modelTurn: false,
            runsShell: false,
            network: false,
            browserLaunch: false,
            readsSecrets: false,
            writes: false,
            startsServer: false
          }
        })
      });
    }
  });

  it("keeps hidden continuation commands out of default completion while preserving explicit dispatch", async () => {
    const surface = createSurface();
    const completionNames = surface.registry.completionNames();

    for (const token of [
      "/desktop",
      "/app",
      "/remote-control",
      "/rc",
      "/mobile",
      "/ios",
      "/android"
    ]) {
      expect(completionNames).not.toContain(token);
    }
    // TUI-B09 (X19): /unarchive is retired too; it stays routable but leaves Tab completion.
    expect(completionNames).not.toContain("/unarchive");

    for (const { line, command, invokedAs } of [
      { line: "/desktop --json", command: "/desktop", invokedAs: "/desktop" },
      { line: "/app --json", command: "/desktop", invokedAs: "/app" },
      { line: "/rc --json", command: "/remote-control", invokedAs: "/rc" },
      { line: "/android --json", command: "/mobile", invokedAs: "/android" }
    ]) {
      const receipt = await oneExternalPlatformReceipt(line);
      expect(receipt).toEqual(expect.objectContaining({
        command,
        invokedAs,
        status: "guidance-only"
      }));
    }
  });

  it("emits session-aware native continuation setup receipts for desktop, mobile, and remote control", async () => {
    for (const { line, command, kind, aliases, localPreparation, verification } of [
      {
        line: "/desktop --json",
        command: "/desktop",
        kind: "desktop",
        aliases: ["/app"],
        localPreparation: ["/export --json", "/handoff --json", "/sessions --json"],
        verification: ["/status --json", "/sessions --json", "/handoff --json"]
      },
      {
        line: "/rc --json",
        command: "/remote-control",
        kind: "remote-control",
        aliases: ["/rc"],
        localPreparation: ["/realtime --json", "/realtime attach session-a --server <server> --json", "/tasks --json", "/handoff --json"],
        verification: ["/realtime --json", "/tasks --json", "/sessions --json"]
      },
      {
        line: "/android --json",
        command: "/mobile",
        kind: "mobile",
        aliases: ["/ios", "/android"],
        localPreparation: ["/copy-context --json", "/export --json", "/handoff --json"],
        verification: ["/sessions --json", "/handoff --json"]
      }
    ]) {
      const receipt = await oneExternalPlatformReceipt(line) as {
        command: string;
        continuationSetup: {
          protocol: string;
          kind: string;
          status: string;
          command: string;
          aliases: string[];
          currentSessionId: string;
          currentProjectId: string;
          workspaceRoot: string;
          resumableSessionsCommand: string;
          currentResumeCommand: string;
          handoffCommand: string;
          exportCommand: string;
          copyContextCommand: string;
          transferStarted: boolean;
          browserOpened: boolean;
          qrPrinted: boolean;
          socketOpened: boolean;
          workspaceMutation: boolean;
          tokenRead: boolean;
          modelTurn: boolean;
          localPreparation: string[];
          externalSteps: string[];
          verification: string[];
          next: string[];
        };
      };

      expect(receipt).toEqual(expect.objectContaining({ command }));
      expect(receipt.continuationSetup).toEqual(expect.objectContaining({
        protocol: "omega-chat-session-continuation/v0",
        kind,
        status: "receipt-only",
        command,
        aliases,
        currentSessionId: "session-a",
        currentProjectId: "project-a",
        workspaceRoot: "/workspace",
        resumableSessionsCommand: "/sessions --json",
        currentResumeCommand: "/resume session-a --json",
        handoffCommand: "/handoff --json",
        exportCommand: "/export --json",
        copyContextCommand: "/copy-context --json",
        transferStarted: false,
        browserOpened: false,
        qrPrinted: false,
        socketOpened: false,
        workspaceMutation: false,
        tokenRead: false,
        modelTurn: false,
        localPreparation,
        verification,
        next: localPreparation
      }));
      expect(receipt.continuationSetup.externalSteps.length).toBeGreaterThan(0);
      expectSafeBoundary(receipt as unknown as Record<string, unknown>);
    }
  });

  it("keeps messaging setup compatibility inspectable but not registered as a live slash command", async () => {
    const surface = createSurface();
    expect(surface.registry.resolve("/messaging-setup --json")).toBeUndefined();
    expect(surface.registry.resolve("/install-slack-app --json")).toBeUndefined();

    const inventory = await oneExternalPlatformInventory("/platforms messaging-setup --json") as {
      filters: { query: string };
      commands: Array<{
        command: string;
        inventoryOnly: boolean;
        hiddenByDefault: boolean;
        localAction: { command: string; executesInReceipt: boolean; modelTurn: boolean };
        capability: { status: string; localAlternatives: string[] };
      }>;
    };
    expect(inventory.filters).toEqual({ query: "messaging-setup" });
    expect(inventory.commands).toEqual([
      expect.objectContaining({
        command: "/messaging-setup",
        inventoryOnly: true,
        hiddenByDefault: true,
        localAction: expect.objectContaining({
          command: "/copy-context --json",
          executesInReceipt: false,
          modelTurn: false
        }),
        capability: expect.objectContaining({
          status: "external-action-required",
          localAlternatives: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
        })
      })
    ]);
  });

  it("emits native onboarding flow receipts for powerup and team onboarding", async () => {
    for (const { line, command, kind, stepIds, next } of [
      {
        line: "/powerup --json",
        command: "/powerup",
        kind: "first-run",
        stepIds: ["quickstart", "instructions", "onboarding", "questions", "bootstrap", "plan", "apply", "check", "terminal", "verify", "readiness"],
        next: [
          "/quickstart --json",
          "/instructions --json",
          "/onboarding --json",
          "/setup next --json",
          "/setup questions --json",
          "/setup bootstrap --write --yes --json",
          "/setup plan --answers .omega/setup.answers.json --json",
          "/setup apply --answers .omega/setup.answers.json --yes --json",
          "/setup check --json",
          "/setup verify --json",
          "/terminal-setup --json",
          "/readiness --json"
        ]
      },
      {
        line: "/team-onboarding --json",
        command: "/team-onboarding",
        kind: "team",
        stepIds: ["questions", "bootstrap", "components", "handoff", "sessions"],
        next: ["/setup questions --json", "/setup bootstrap --write --yes --json", "/components --json", "/handoff --json"]
      }
    ]) {
      const receipt = await oneExternalPlatformReceipt(line) as {
        command: string;
        onboardingFlow: {
          protocol: string;
          kind: string;
          status: string;
          command: string;
          hostedFlowStarted: boolean;
          browserOpened: boolean;
          workspaceMutation: boolean;
          tokenRead: boolean;
          modelTurn: boolean;
          steps: Array<{ id: string; command: string; required: boolean }>;
          verification: string[];
          externalSteps: string[];
          next: string[];
        };
      };

      expect(receipt).toEqual(expect.objectContaining({ command }));
      expect(receipt.onboardingFlow).toEqual(expect.objectContaining({
        protocol: "omega-chat-onboarding-flow/v0",
        kind,
        status: "receipt-only",
        command,
        hostedFlowStarted: false,
        browserOpened: false,
        workspaceMutation: false,
        tokenRead: false,
        modelTurn: false,
        next
      }));
      expect(receipt.onboardingFlow.steps.map((step) => step.id)).toEqual(stepIds);
      expect(receipt.onboardingFlow.steps.filter((step) => step.required).length).toBeGreaterThanOrEqual(4);
      expect(receipt.onboardingFlow.verification.length).toBeGreaterThanOrEqual(3);
      expect(receipt.onboardingFlow.externalSteps.length).toBeGreaterThan(0);
      if (command === "/powerup") {
        expect(receipt.onboardingFlow.verification).toEqual([
          "/setup check --json",
          "/setup verify --json",
          "/setup smoke --json",
          "/readiness --json",
          "/workflow m1 --json"
        ]);
        expect(receipt.onboardingFlow.externalSteps.join(" ")).toContain("outside chat");
        expect(receipt.onboardingFlow.next).toEqual(expect.arrayContaining([
          "/instructions --json",
          "/onboarding --json",
          "/terminal-setup --json",
          "/readiness --json"
        ]));
      }
      expectSafeBoundary(receipt as unknown as Record<string, unknown>);
    }
  });

  it("starts deep research through the local background runtime", async () => {
    const started: Array<{ question: string; json: boolean }> = [];
    const surface = createSurface(false, undefined, {
      startDeepResearchTask: async (question, json) => {
        started.push({ question, json });
      }
    });

    await expect(surface.registry.dispatch("/deep-research compare terminal agents --json", undefined)).resolves.toBe(true);
    expect(started).toEqual([{ question: "compare terminal agents", json: true }]);
    expect(surface.out.text()).toBe("");
  });

  it("shows the team folder inventory and missing connector next steps", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-team-onboarding-"));
    mkdirSync(path.join(home, "skills", "release-review"), { recursive: true });
    writeFileSync(path.join(home, "skills", "release-review", "SKILL.md"), [
      "---",
      "name: release-review",
      "description: Review a release with the team tools.",
      "---",
      "Review GitHub issues before shipping."
    ].join("\n"));
    mkdirSync(path.join(home, "workflows"), { recursive: true });
    writeFileSync(path.join(home, "workflows", "team-review.workflow.json"), JSON.stringify({
      id: "team-review",
      name: "Release review",
      description: "Review a release in Notion.",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "final", kind: "output", config: { inputFrom: "input" } }
      ],
      edges: [{ id: "input-final", source: "input", target: "final" }]
    }));

    const workspace = mkdtempSync(path.join(os.tmpdir(), "omega-team-workspace-"));
    const surface = createSurface(false, undefined, {
      workspaceRoot: workspace,
      env: { HOME: home, OMEGA_HOME: home }
    });
    await expect(surface.registry.dispatch("/team-onboarding --json", undefined)).resolves.toBe(true);

    const [line] = jsonLines(surface.out.text()) as Array<{
      externalPlatform: {
        teamOnboarding: {
          protocol: string;
          skills: Array<{ name: string; description: string; connectors: string[] }>;
          workflows: Array<{ command: string; description: string; connectors: string[] }>;
          connectors: Array<{ id: string; connected: boolean; referencedBy: string[]; connectCommand?: string }>;
          tryFirst: string;
        };
      };
    }>;
    const inventory = line!.externalPlatform.teamOnboarding;
    expect(inventory.protocol).toBe("omega-chat-team-onboarding/v1");
    expect(inventory.skills).toEqual([
      expect.objectContaining({ name: "release-review", description: "Review a release with the team tools.", connectors: expect.arrayContaining(["github"]) })
    ]);
    expect(inventory.workflows).toEqual([
      expect.objectContaining({ command: "/team-review", description: "Review a release in Notion.", connectors: expect.arrayContaining(["notion"]) })
    ]);
    expect(inventory.connectors).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "github", connected: false, referencedBy: ["release-review"], connectCommand: "/connect --json" }),
      expect.objectContaining({ id: "notion", connected: false, referencedBy: ["/team-review"], connectCommand: "/connect --json" })
    ]));
    expect(inventory.tryFirst).toContain("/team-review");
  });

  it("keeps hosted backend workflow commands inventory-only", async () => {
    const surface = createSurface();

    for (const line of [
      "/batch migrate src to new renderer --json",
      "/routines 5m check release status --json",
      "/autofix-pr fix flaky tests --json",
      "/ultrareview 123 --json",
      "/ultraplan release plan --json"
    ]) {
      expect(surface.registry.resolve(line), `${line} should stay hidden until hosted backend support exists`).toBeUndefined();
    }

    const inventory = await oneExternalPlatformInventory("/platforms ultraplan --json") as {
      commands: Array<{ command: string; inventoryOnly: boolean; capability: { status: string; reason: string }; workflowPlan?: unknown }>;
    };
    expect(inventory.commands).toEqual([
      expect.objectContaining({
        command: "/ultraplan",
        inventoryOnly: true,
        capability: expect.objectContaining({
          status: "external-action-required",
          reason: expect.stringContaining("not available in this chat build")
        })
      })
    ]);
    expect(inventory.commands[0]!.workflowPlan).toBeUndefined();
  });

  it("emits structured receipts for local terminal and settings posture commands", async () => {
    const surface = createSurface();

    for (const line of [
      "/chrome --json",
      "/plugin install local-tools --json",
      "/tui fullscreen --json",
      "/color cyan --json",
      "/focus --json",
      "/scroll-speed --json"
    ]) {
      await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);
    }

    const receipts = jsonLines(surface.out.text()) as Array<{
      externalPlatform: {
        protocol: string;
        command: string;
        category: string;
        status: string;
        requestedArgs: string[];
        boundary: { modelTurn: boolean };
        capability: {
          status: string;
          localAvailable: boolean;
          externalActionRequired: boolean;
          futureIntegration: boolean;
          localAlternatives: string[];
          externalActions: string[];
        };
      };
    }>;
    expect(receipts.map((entry) => entry.externalPlatform)).toEqual([
      expect.objectContaining({ command: "/chrome", category: "integration", requestedArgs: [] }),
      expect.objectContaining({ command: "/plugin", category: "integration", requestedArgs: ["install", "local-tools"] }),
      expect.objectContaining({ command: "/tui", category: "terminal", requestedArgs: ["fullscreen"] }),
      expect.objectContaining({ command: "/color", category: "terminal", requestedArgs: ["cyan"] }),
      expect.objectContaining({ command: "/focus", category: "terminal", requestedArgs: [] }),
      expect.objectContaining({ command: "/scroll-speed", category: "terminal", requestedArgs: [] })
    ]);
    for (const { externalPlatform } of receipts) {
      expect(externalPlatform.protocol).toBe("omega-chat-external-platform/v0");
      expect(externalPlatform.status).toBe("guidance-only");
      expect(externalPlatform.boundary).toEqual(expect.objectContaining({ modelTurn: false }));
      expect(externalPlatform.capability.localAvailable).toBe(true);
    }
    // /cd is a real command now (cd-surface.ts), so /chrome leads the posture receipts.
    expect(receipts[0]!.externalPlatform.capability).toEqual(expect.objectContaining({
      status: "external-action-required",
      externalActionRequired: true,
      futureIntegration: false,
      externalActions: expect.arrayContaining(["configure browser integration from the host app or extension settings"])
    }));
    expect(receipts.find((entry) => entry.externalPlatform.command === "/loop")).toBeUndefined();
  });

  // TUI-B09 (X19, lead ruling 147): every registered external command changes nothing here, so the human view
  // is one line naming the real way. The capability and local-action detail moved to the --json receipt.
  it("prints capability status in platform receipts (--json; the human view is one line)", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/chrome", undefined)).resolves.toBe(true);
    expect(surface.out.text()).toBe("  /chrome → /browser shows the browser tools Omega can drive\n");

    const receipt = await oneExternalPlatformReceipt("/chrome --json") as {
      capability: { status: string };
      localAction: { command: string };
      commands: { local: string[] };
    };
    expect(receipt.capability.status).toBe("external-action-required");
    expect(receipt.localAction.command).toBe("/apps --json");
    expect(receipt.commands.local).toEqual(["/apps --json", "/plugins --json", "/doctor --json"]);
  });

  it("fills requested arguments into local actions (--json; the human view is one line)", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/image screenshot.png", undefined)).resolves.toBe(true);
    expect(surface.out.text()).toBe("  /image → attach an image in your message with @<path> (for example @screenshot.png) or paste from the clipboard with Ctrl+V\n");

    const receipt = await oneExternalPlatformReceipt("/image screenshot.png --json") as {
      localAction: { kind: string; command: string; usesRequestedArgs: boolean };
      commands: { local: string[]; external: string[] };
    };
    expect(receipt.localAction).toEqual(expect.objectContaining({ kind: "composer-input", command: "@screenshot.png", usesRequestedArgs: true }));
    expect(receipt.commands.local).toEqual(["@<path>", "/context --json", "/handoff --json"]);
    expect(receipt.commands.external).toEqual(["paste images from the clipboard with Ctrl+V or mention @<path> in chat"]);
  });

  it("keeps profile posture on supported inspection actions", async () => {
    const receipt = await oneExternalPlatformReceipt("/profile release --json") as {
      command: string;
      requestedArgs: string[];
      localAction: {
        kind: string;
        command: string;
        template: string;
        usesRequestedArgs: boolean;
        argumentPolicy: string;
        executesInReceipt: boolean;
        modelTurn: boolean;
      };
      capability: { localAlternatives: string[] };
      commands: { local: string[] };
      next: string[];
    };

    expect(receipt).toEqual(expect.objectContaining({
      command: "/profile",
      requestedArgs: ["release"],
      localAction: expect.objectContaining({
        kind: "slash-command",
        command: "/config --json",
        template: "/config --json",
        usesRequestedArgs: false,
        argumentPolicy: "inspect-requested-args",
        executesInReceipt: false,
        modelTurn: false
      })
    }));
    expect(receipt.commands.local).toEqual(["/config --json", "/settings --json", "/handoff --json"]);
    expect(receipt.next).toEqual(["/config --json", "/settings --json", "/handoff --json"]);
    expect(receipt.capability.localAlternatives).toEqual(["/config --json", "/settings --json", "/handoff --json"]);
    expect(JSON.stringify(receipt)).not.toContain("omega chat --profile");

    // TUI-B09: the human view is one line pointing at the real profile command.
    const surface = createSurface();
    await expect(surface.registry.dispatch("/profile release", undefined)).resolves.toBe(true);
    expect(surface.out.text()).toBe("  /profile → /profiles lists your profiles; /profiles use <name> switches to one\n");
    expect(surface.out.text()).not.toContain("omega chat --profile");
  });

  it("CHAT-LINE-007 bare retired aliases return replacement guidance without arguments", async () => {
    const surface = createSurface();
    const names = ["/enable", "/disable", "/profile", "/image"];
    for (const name of names) await expect(surface.registry.dispatch(`${name} --json`, undefined)).resolves.toBe(true);
    expect(jsonLines(surface.out.text())).toEqual(names.map((command) => ({
      externalPlatform: expect.objectContaining({
        protocol: "omega-chat-external-platform/v0",
        command,
        status: "guidance-only",
        requestedArgs: [],
        boundary: { modelTurn: false, runsShell: false, network: false, browserLaunch: false, readsSecrets: false, writes: false, startsServer: false },
        commands: expect.objectContaining({ local: expect.any(Array) }),
        next: expect.any(Array)
      })
    })));
  });

  it("rejects invalid enum values while showing allowed values", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/color teal --json", undefined)).resolves.toBe(true);

    expect(surface.out.text()).not.toContain("omega-chat-external-platform/v0");
    expect(jsonLines(surface.out.text())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/color teal --json",
          token: "/color",
          reason: "invalid-arguments",
          args: "teal --json",
          detail: "expected default|red|blue|green|yellow|purple|orange|pink|cyan",
          valid: ["--json", "default", "red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]
        })
      }
    ]);
  });

  it("does not register hosted loop or cloud-environment aliases as live slash commands", () => {
    const surface = createSurface();

    expect(surface.registry.resolve("/proactive 5m inspect CI --json")).toBeUndefined();
    expect(surface.registry.resolve("/loop 5m inspect CI --json")).toBeUndefined();
    expect(surface.registry.resolve("/remote-env --json")).toBeUndefined();
  });

  it("covers provider setup, reload posture, and legacy billing aliases", async () => {
    const surface = createSurface();

    for (const line of [
      "/setup-bedrock --json",
      "/setup-vertex --json",
      "/extra-usage --json",
      "/reload-plugins --force --json",
      "/reload-skills --json"
    ]) {
      await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);
    }

    const receipts = jsonLines(surface.out.text()) as Array<{
      externalPlatform: { command: string; invokedAs: string; requestedArgs: string[]; boundary: { readsSecrets: boolean; network: boolean } };
    }>;
    expect(receipts.map((entry) => entry.externalPlatform)).toEqual([
      expect.objectContaining({ command: "/setup-bedrock", requestedArgs: [], boundary: expect.objectContaining({ readsSecrets: false, network: false }) }),
      expect.objectContaining({ command: "/setup-vertex", requestedArgs: [], boundary: expect.objectContaining({ readsSecrets: false, network: false }) }),
      expect.objectContaining({ command: "/usage-credits", invokedAs: "/extra-usage", requestedArgs: [], boundary: expect.objectContaining({ readsSecrets: false, network: false }) }),
      expect.objectContaining({ command: "/reload-plugins", requestedArgs: ["--force"], boundary: expect.objectContaining({ readsSecrets: false, network: false }) }),
      expect.objectContaining({ command: "/reload-skills", requestedArgs: [], boundary: expect.objectContaining({ readsSecrets: false, network: false }) })
    ]);
  });

  it("explains /setup-bedrock's supported chat route and static auth", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/setup-bedrock --json", undefined)).resolves.toBe(true);
    const [receipt] = jsonLines(surface.out.text()) as Array<{
      externalPlatform: { purpose: string; commands: { local: string[]; external: string[] }; next: string[] };
    }>;
    const bedrock = receipt!.externalPlatform;
    expect(bedrock.purpose).toContain("supports Amazon Bedrock through --backend bedrock --model <id>");
    expect(bedrock.commands.external.join(" ")).toContain("static-key AWS profile");
    expect(bedrock.commands.external.join(" ")).toContain("AWS_BEARER_TOKEN_BEDROCK");
    expect(bedrock.commands.external.join(" ")).toContain("omega chat --backend bedrock --model <model id>");
    expect(bedrock.commands.local).toEqual(expect.arrayContaining(["/models --json", "/setup verify --json"]));
    expect(surface.registry.resolve("/setup-bedrock")?.command.summary).toMatch(/Bedrock chat setup posture/);
    // TUI-B09 (X19): retired, so it is no longer offered in the catalog; typed, it answers in one line.
    expect(new Map(CHAT_COMMAND_PALETTE).get("/setup-bedrock")).toBeUndefined();
    const human = createSurface();
    await expect(human.registry.dispatch("/setup-bedrock", undefined)).resolves.toBe(true);
    expect(human.out.text()).toBe("  /setup-bedrock → use omega chat --backend bedrock --model <id> with static AWS credentials or AWS_BEARER_TOKEN_BEDROCK and a region\n");
  });

  it("covers current provider, diagnostic, account, and skill-helper parity commands as no-turn posture receipts", async () => {
    const surface = createSurface();

    for (const line of [
      "/claude-api --json",
      "/experimental compact-summaries --json",
      "/fewer-permission-prompts --json",
      "/heapdump --json",
      "/powerup --json",
      "/passes --json",
      "/stickers --json"
    ]) {
      await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);
    }

    const receipts = jsonLines(surface.out.text()) as Array<{
      externalPlatform: {
        command: string;
        requestedArgs: string[];
        category: string;
        capability: { status: string; localAlternatives: string[]; externalActions: string[] };
        localAction: { kind: string; command: string; template: string; usesRequestedArgs: boolean; argumentPolicy: string; executesInReceipt: boolean; modelTurn: boolean };
        boundary: { modelTurn: boolean; runsShell: boolean; network: boolean; writes: boolean; readsSecrets: boolean };
      };
    }>;
    expect(receipts.map((entry) => entry.externalPlatform)).toEqual([
      expect.objectContaining({
        command: "/claude-api",
        category: "integration",
        requestedArgs: [],
        capability: expect.objectContaining({
          status: "external-action-required",
          localAlternatives: expect.arrayContaining(["/models --json", "/resources --json"])
        })
      }),
      expect.objectContaining({ command: "/experimental", category: "terminal", requestedArgs: ["compact-summaries"] }),
      expect.objectContaining({
        command: "/fewer-permission-prompts",
        category: "terminal",
        requestedArgs: [],
        capability: expect.objectContaining({
          status: "local-alternative-available",
          localAlternatives: expect.arrayContaining(["/permissions --json", "/approve <command-prefix>"])
        })
      }),
      expect.objectContaining({
        command: "/heapdump",
        category: "terminal",
        requestedArgs: [],
        capability: expect.objectContaining({
          localAlternatives: expect.arrayContaining(["/doctor --json", "/debug --json", "/usage --json"])
        })
      }),
      expect.objectContaining({
        command: "/powerup",
        category: "terminal",
        requestedArgs: [],
        capability: expect.objectContaining({
          localAlternatives: expect.arrayContaining([
            "/quickstart --json",
            "/instructions --json",
            "/onboarding --json",
            "/terminal-setup --json",
            "/readiness --json"
          ])
        })
      }),
      expect.objectContaining({ command: "/passes", category: "account", requestedArgs: [] }),
      expect.objectContaining({ command: "/stickers", category: "account", requestedArgs: [] })
    ]);
    for (const { externalPlatform } of receipts) {
      expect(externalPlatform.boundary).toEqual({
        modelTurn: false,
        runsShell: false,
        network: false,
        browserLaunch: false,
        readsSecrets: false,
        writes: false,
        startsServer: false
      });
    }
  });

  it("covers Codex-style session, attachment, and feature-flag parity commands", async () => {
    const surface = createSurface();

    for (const line of [
      "/unarchive old-session --json",
      "/enable cloud-tasks --json",
      "/disable cloud-tasks --json",
      "/profile release --json",
      "/image screenshot.png --json",
      "/yolo --json"
    ]) {
      await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);
    }

    const receipts = jsonLines(surface.out.text()) as Array<{
      externalPlatform: {
        command: string;
        requestedArgs: string[];
        category: string;
        capability: { status: string; localAlternatives: string[]; externalActions: string[] };
        continuationSetup?: {
          protocol: string;
          kind: string;
          currentSessionId: string;
          resumableSessionsCommand: string;
          currentResumeCommand: string;
          handoffCommand: string;
          exportCommand: string;
          copyContextCommand: string;
          remoteEndpoint?: string;
          remoteAttachCommand?: string;
          targetSessionId?: string;
          targetResumeCommand?: string;
          socketOpened: boolean;
          modelTurn: boolean;
          localPreparation: string[];
          next: string[];
        };
        boundary: { modelTurn: boolean; runsShell: boolean; network: boolean; writes: boolean; readsSecrets: boolean };
      };
    }>;
    expect(receipts.map((entry) => entry.externalPlatform)).toEqual([
      expect.objectContaining({
        command: "/unarchive",
        category: "continue-session",
        requestedArgs: ["old-session"],
        continuationSetup: expect.objectContaining({
          protocol: "omega-chat-session-continuation/v0",
          kind: "unarchive",
          currentSessionId: "session-a",
          currentResumeCommand: "/resume session-a --json",
          targetSessionId: "old-session",
          targetResumeCommand: "/resume old-session --json",
          socketOpened: false,
          modelTurn: false,
          localPreparation: ["/sessions --json", "/resume old-session --json", "/fork --json"],
          next: ["/sessions --json", "/resume old-session --json"]
        })
      }),
      expect.objectContaining({ command: "/enable", category: "terminal", requestedArgs: ["cloud-tasks"] }),
      expect.objectContaining({ command: "/disable", category: "terminal", requestedArgs: ["cloud-tasks"] }),
      expect.objectContaining({
        command: "/profile",
        category: "terminal",
        requestedArgs: ["release"],
        localAction: expect.objectContaining({
          kind: "slash-command",
          command: "/config --json",
          template: "/config --json",
          usesRequestedArgs: false,
          argumentPolicy: "inspect-requested-args",
          executesInReceipt: false,
          modelTurn: false
        }),
        capability: expect.objectContaining({
          localAlternatives: expect.arrayContaining(["/config --json", "/settings --json", "/handoff --json"])
        })
      }),
      expect.objectContaining({
        command: "/image",
        category: "terminal",
        requestedArgs: ["screenshot.png"],
        localAction: expect.objectContaining({
          kind: "composer-input",
          command: "@screenshot.png",
          template: "@<path>",
          usesRequestedArgs: true
        }),
        capability: expect.objectContaining({
          externalActions: expect.arrayContaining(["paste images from the clipboard with Ctrl+V or mention @<path> in chat"])
        })
      }),
      expect.objectContaining({
        command: "/yolo",
        category: "terminal",
        requestedArgs: [],
        capability: expect.objectContaining({
          localAlternatives: expect.arrayContaining(["/permissions --json", "/approve <command-prefix>"])
        })
      })
    ]);
    for (const { externalPlatform } of receipts) {
      expect(externalPlatform.boundary).toEqual({
        modelTurn: false,
        runsShell: false,
        network: false,
        browserLaunch: false,
        readsSecrets: false,
        writes: false,
        startsServer: false
      });
    }
  });

  it("rejects extra args for no-arg platform aliases as typed command errors", async () => {
    for (const { line, token, args } of [
      { line: "/desktop launch --json", token: "/desktop", args: "launch --json" },
      { line: "/rc connect --json", token: "/rc", args: "connect --json" },
      { line: "/android emulator --json", token: "/android", args: "emulator --json" }
    ]) {
      const surface = createSurface();

      await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);

      expect(surface.out.text()).not.toContain("omega-chat-external-platform/v0");
      expect(jsonLines(surface.out.text())).toEqual([
        {
          commandError: expect.objectContaining({
            protocol: "omega-chat-command-error/v0",
            input: line,
            token,
            reason: "invalid-arguments",
            args,
            detail: "expected no extra arguments"
          })
        }
      ]);
    }
  });

  it("validates no-arg and enum-style platform commands with typed command errors", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/desktop now --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/voice maybe --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/voice hold --json", undefined)).resolves.toBe(true);

    const lines = jsonLines(surface.out.text()) as Array<{
      commandError?: { protocol: string; token: string; reason: string; args?: string; detail: string };
      externalPlatform?: { command: string; requestedArgs: string[] };
    }>;
    expect(lines[0]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/desktop",
        reason: "invalid-arguments",
        args: "now --json",
        detail: "expected no extra arguments"
      })
    });
    expect(lines[1]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/voice",
        reason: "invalid-arguments",
        args: "maybe --json",
        detail: "expected hold|tap|off"
      })
    });
    expect(lines[2]).toEqual({
      externalPlatform: expect.objectContaining({
        command: "/voice",
        requestedArgs: ["hold"]
      })
    });
  });
});

function externalPlatformWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "external platform parity work needs organism evidence",
      signalCount: 3,
      signals: ["hermes parity", "external platforms", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-external-platform",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /platforms --json before claiming external-platform parity readiness."]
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
