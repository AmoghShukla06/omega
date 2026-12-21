import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { displayChatCommandForHuman } from "./command-center.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  commandPaletteRecords,
  renderCommandCheatsheet,
  renderCommandHome,
  renderCommandPalette,
  renderCommandQuickstart,
  renderUnknownSlashCommand
} from "./command-palette.js";
import { externalPlatformCommandReferences } from "./external-platform-surface.js";
import { slashDiscoveryVisibility } from "./tui/slash-discovery.js";
import { TUI_NATIVE_COMMANDS } from "./tui/slash.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";
import { CHAT_SETUP_COMMAND_REFERENCE } from "./setup-wizard.js";
import { CHAT_TERMINAL_COMMAND_REFERENCE } from "./terminal-command-reference.js";

const FIRST_RUN_SETUP_LINE = `First-run setup: ${CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS.map(displayChatCommandForHuman).join(" -> ")}`;
const MANUAL_HANDOFF_LINE = `Manual handoff: ${CHAT_MANUAL_HANDOFF_COMMANDS.map(displayChatCommandForHuman).join(" -> ")}`;

const FIRST_RELEASABLE_INSPECTION_PATH = [
  "/release --json",
  "/release checklist --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  "/release notes --json",
  "/components --json",
  "/framework --json",
  "/readiness --json",
  "/progress --json",
  "/blockers --json"
] as const;

const RELEASE_STATUS_SHORTCUTS = [
  "/release",
  "/ship",
  "/m1-release",
  "/release-status"
] as const;

const ACTIONABLE_COMMAND_DETAILS = [
  ["/today", "/now"],
  ["/home", "/home"],
  ["/quickstart", "/quickstart"],
  ["/activity", "/activity"],
  ["/actions", "/actions"],
  ["/setup", "/setup"],
  ["/components", "/components"],
  ["/framework", "/framework"],
  ["/connect", "/connect"],
  ["/channels", "/channels"],
  ["/notifications", "/notifications"],
  ["/release", "/release"],
  ["/commands", "/help"],
  ["/add", "/add"],
  ["/mention", "/mention"],
  ["/read-only", "/read-only"],
  ["/run", "/run"],
  ["/test", "/test"],
  ["/diff", "/diff"],
  ["/undo", "/undo"],
  ["/background", "/background"],
  ["/merge-task", "/merge-task"],
    ["/copy-context", "/copy-context"],
    ["/handoff", "/handoff"],
    ["/summary", "/recap"],
      ["/search", "/history"],
      ["/again", "/retry"],
    ["/response", "/last"],
    ["/details", "/verbose"],
      ["/theme", "/theme"],
  ["/statusline", "/statusline"],
  ["/keymap", "/keymap"],
  ["/vim", "/vim"],
  ["/sandbox", "/sandbox"],
  ["/permissions", "/permissions"],
  ["/sandbox-add-read-dir", "/sandbox-add-read-dir"],
  ["/approve", "/approve"],
  ["/archive", "/archive"],
  ["/delete", "/delete"],
  ["/import", "/import"],
  ["/memories", "/memory"],
  ["/security-review", "/security-review"],
  ["/apps", "/apps"],
  ["/plugins", "/plugins"],
  ["/hooks", "/hooks"],
  ["/skills", "/skills"],
  ["/ide", "/ide"],
  ["/feedback", "/feedback"],
  ["/logout", "/logout"]
] as const;

const FRAMEWORK_INTEGRATION_INSPECTION_PATH = [
  "/components --json",
  "/capabilities --json",
  "/tools --json",
  "/mcp list --json",
  "/resources --json",
  "/prompts registry --json",
  "/permissions --json"
] as const;

const RELEASE_TODAY_TERMINAL_CHAT_PATH = [
  "/now --json",
  "/onboarding --json",
  "/components --json",
  "/activity --json",
  "/queue --json",
  "/actions --json",
  "/commands --json",
  "/release checklist --json",
  "/release run --json",
  "/release evidence --json",
  "/dogfood --json",
  "/copy-context --json",
  "/handoff --json"
] as const;

const RELEASE_PACKAGE_SEQUENCE_METADATA = {
  protocol: "omega-chat-m1-release-package-sequence/v0",
  command: "/release package --json",
  path: "releasePackage.finalSequence",
  commands: ["/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS],
  afterRunProofCommand: "/release package --json",
  runnerDisposition: "after-run-proof"
} as const;

const RELEASE_PROOF_METADATA = {
  command: "/release --json",
  receiptProtocol: "omega-chat-m1-release/v0",
  verificationProtocol: "omega-chat-m1-release-verification/v0",
  path: "release.verification",
  checklistCommand: "/release checklist --json",
  checklistProtocol: "omega-chat-m1-release-checklist/v0",
  checklistPath: "releaseChecklist",
  runCommand: "/release run --json",
  runProtocol: "omega-chat-m1-release-run/v0",
  runPath: "releaseRun",
  evidenceCommand: "/release evidence --json",
  evidenceProtocol: "omega-chat-m1-release-run-artifact-inspection/v0",
  evidencePath: "releaseRunArtifact",
  packageCommand: "/release package --json",
  packageProtocol: "omega-chat-m1-release-package/v0",
  packagePath: "releasePackage",
  packageProofCommand: "/release package-proof --json",
  packageProofProtocol: "omega-chat-m1-release-package-proof/v0",
  packageProofPath: "releasePackageProof",
  packageEvidenceCommand: "/release package-evidence --json",
  packageEvidenceProtocol: "omega-chat-m1-release-package-proof-artifact-inspection/v0",
  packageEvidencePath: "releasePackageProofArtifact",
  notesCommand: "/release notes --json",
  notesProtocol: "omega-chat-m1-release-notes/v0",
  notesPath: "releaseNotes",
  handoffPackageProtocol: "omega-chat-m1-release-handoff-package/v0",
  handoffPackagePath: "release.handoffPackage",
  releasePackageSequence: RELEASE_PACKAGE_SEQUENCE_METADATA,
  description: "read the M-1.R0 no-execution release verification proof contract"
} as const;

function parseJson<T>(text: string): T {
  return JSON.parse(text.trim()) as T;
}

describe("command palette release-phase discovery", () => {
  // TUI-B09 (X19): the release and framework commands are listed only for maintainers (OMEGA_MAINTAINER=1);
  // this block pins that maintainer catalog. The default listing is pinned in offered-commands.test.ts.
  beforeEach(() => {
    vi.stubEnv("OMEGA_MAINTAINER", "1");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("renders a compact home help surface backed by palette categories and effect labels", () => {
    const human = renderCommandHome();
    expect(human).toContain("Omega chat help:");
    expect(human).toContain("Command center:");
    expect(human).toContain("next /instructions --json");
    expect(human).toContain("path first-run setup -> live status -> component audit -> manual handoff -> release readiness -> actions");
    expect(human).toContain(`components ${CHAT_FRAMEWORK_ORGAN_COMMANDS.join(" -> ")}`);
    expect(human).toContain("backend backend-heavy messaging/cloud/app commands stay hidden until an explicit receipt or provider setup asks for them");
    expect(human).toContain("Top First-Run: move through the local command guide loop before choosing setup, context, work, or release commands");
    expect(human).toContain("PM Priority: build and verify in order: first-run setup, live status, component audit, manual handoff, release readiness, then actions");
    expect(human).toContain("Release Today: ship the terminal chat baseline without exposing backend-only promises");
    expect(human).toContain("Current Readiness: read the local readiness strip, then jump to setup, context, work, release proof, or handoff");
    expect(human).toContain("Connection and Setup: inspect local/manual connection handoff, permissions, and setup readiness");
    expect(human).toContain("Files and Context: show, pin, trim, map, and copy workspace context before asking for work");
    expect(human).toContain("Checks and Work: plan verification, run governed commands, inspect diffs, review, and recover edits");
    expect(human).toContain("/setup next --json");
    expect(human).toContain("/quickstart");
    expect(human).toContain("/commands --json");
    expect(human).toContain("/help <query>");
    expect(human).toContain("/actions --json");
    expect(human).toContain("/context next --json");
    expect(human).toContain("/release checklist --json");
    expect(human).toContain("/copy-context --json");
    expect(human).not.toContain("/connect messaging --json");
    expect(human).toContain("/mention");
    expect(human).toContain("/run");
    expect(human).toContain("/workflows --json");
    expect(human).toContain("/todos --json");
    expect(human).toContain("/review");
    expect(human).toContain("[instant — nothing sent to the AI; safety:");
    expect(human).toContain("[asks the AI; safety: Starts a model turn]");
    expect(human).toContain("Effect labels:");
    expect(human).toContain("instant — nothing sent to the AI: No model turn");
    expect(human).toContain("runs an AI workflow: Starts a model-backed workflow");

    const parsed = parseJson<{
      home: {
        protocol: string;
        modelTurn: boolean;
        commandCenter: {
          protocol: string;
          status: string;
          headline: string;
          nextCommand: string;
          primaryPath: Array<{ order: number; id: string; label: string; command: string; intent: string }>;
          componentAuditCommands: string[];
          commandDiscoveryCommands: string[];
          backendBoundary: { status: string; allowedWhen: string; hiddenExamples: string[] };
          safety: Record<string, boolean>;
        };
        inventory: { total: number; visible: number };
        sections: Array<{
          title: string;
          commands: Array<{
            name: string;
            displayCommand: string;
            category: string;
            categoryLabel: string;
            turnEffect: string;
            effectLabel: string;
            safetyLabel: string;
          }>;
        }>;
        effectLabels: Array<{ id: string; label: string; safetyLabel: string; startsModelTurn: boolean }>;
        next: string[];
      };
    }>(renderCommandHome([], { json: true }));

    expect(parsed.home).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-home/v0",
      modelTurn: false,
      next: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json"]
    }));
    expect(parsed.home.commandCenter).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-center/v0",
      status: "release-first",
      nextCommand: "/instructions --json",
      componentAuditCommands: CHAT_FRAMEWORK_ORGAN_COMMANDS,
      commandDiscoveryCommands: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json", "/commands --all"],
      backendBoundary: expect.objectContaining({
        status: "hidden-by-default",
        allowedWhen: "explicit-receipt-or-provider-setup",
        hiddenExamples: expect.arrayContaining(["/cloud", "/install-slack-app", "/remote-env"])
      }),
      safety: expect.objectContaining({
        commandOnly: true,
        localChatLayerOnly: true,
        startsModelTurn: false,
        liveNetwork: false,
        writes: false
      })
    }));
    expect(parsed.home.commandCenter.primaryPath.map((stage) => stage.label)).toEqual([
      "first-run setup",
      "live status",
      "component audit",
      "manual handoff",
      "release readiness",
      "actions"
    ]);
    expect(parsed.home.inventory.total).toBeGreaterThan(parsed.home.inventory.visible);
    expect(parsed.home.sections.map((section) => section.title)).toEqual([
      "Top First-Run",
      "PM Priority",
      "Release Today",
      "Current Readiness",
      "Connection and Setup",
      "Files and Context",
      "Checks and Work"
    ]);
    const priority = parsed.home.sections.find((section) => section.title === "PM Priority");
    expect(priority?.commands.map((row) => row.displayCommand)).toEqual([
      "/instructions",
      "/components --json",
      "/activity --json",
      "/commands --json",
      "/release checklist --json"
    ]);
    expect(priority?.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "/instructions", displayCommand: "/instructions", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/components", displayCommand: "/components --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/activity", displayCommand: "/activity --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/help", displayCommand: "/commands --json", aliases: expect.arrayContaining(["/commands"]), turnEffect: "command-only" }),
      expect.objectContaining({ name: "/release", displayCommand: "/release checklist --json", turnEffect: "command-only" })
    ]));
    const releaseToday = parsed.home.sections.find((section) => section.title === "Release Today");
    expect(releaseToday?.commands.map((row) => row.displayCommand)).toEqual([
      "/now --json",
      "/setup next --json",
      "/components --json",
      "/activity --json",
      "/queue --json",
      "/actions --json",
      "/help <query>",
      "/release checklist --json",
      "/dogfood --json",
      "/copy-context --json",
      "/handoff --json"
    ]);
    expect(releaseToday?.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "/now", displayCommand: "/now --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/setup", displayCommand: "/setup next --json", aliases: expect.arrayContaining(["/onboarding"]), turnEffect: "command-only" }),
      expect.objectContaining({ name: "/components", displayCommand: "/components --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/queue", displayCommand: "/queue --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/actions", displayCommand: "/actions --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/release", displayCommand: "/release checklist --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/handoff", displayCommand: "/handoff --json", turnEffect: "command-only" })
    ]));
    const currentReadiness = parsed.home.sections.find((section) => section.title === "Current Readiness");
    expect(currentReadiness?.commands.map((row) => row.displayCommand)).toEqual([
      "/now --json",
      "/home",
      "/setup next --json",
      "/context next --json",
      "/workflows --json",
      "/release checklist --json",
      "/copy-context --json"
    ]);
    expect(currentReadiness?.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "/now", displayCommand: "/now --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/home", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/setup", displayCommand: "/setup next --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/release", displayCommand: "/release checklist --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/copy-context", displayCommand: "/copy-context --json", turnEffect: "command-only" })
    ]));
    const topFirstRun = parsed.home.sections.find((section) => section.title === "Top First-Run");
    expect(topFirstRun?.commands.map((row) => row.displayCommand)).toEqual([
      "/home",
      "/now --json",
      "/quickstart",
      "/commands --json",
      "/help <query>",
      "/actions --json"
    ]);
    expect(topFirstRun?.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "/home", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/now", displayCommand: "/now --json", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/quickstart", displayCommand: "/quickstart", turnEffect: "command-only" }),
      expect.objectContaining({ name: "/help", displayCommand: "/commands --json", aliases: expect.arrayContaining(["/commands"]), turnEffect: "command-only" }),
      expect.objectContaining({ name: "/help", displayCommand: "/help <query>", aliases: expect.arrayContaining(["/commands"]), turnEffect: "command-only" }),
      expect.objectContaining({ name: "/actions", displayCommand: "/actions --json", turnEffect: "command-only" })
    ]));
    const setup = parsed.home.sections.find((section) => section.title === "Connection and Setup")?.commands.find((row) => row.name === "/setup");
    expect(setup).toEqual(expect.objectContaining({
      category: "setup",
      categoryLabel: "Setup and Safety",
      turnEffect: "command-only",
      effectLabel: "instant — nothing sent to the AI"
    }));
    const connect = parsed.home.sections.find((section) => section.title === "Connection and Setup")?.commands.find((row) => row.name === "/connect");
    expect(connect).toEqual(expect.objectContaining({
      name: "/connect",
      displayCommand: "/copy-context --json",
      turnEffect: "command-only"
    }));
    const run = parsed.home.sections.find((section) => section.title === "Checks and Work")?.commands.find((row) => row.name === "/run");
    expect(run).toEqual(expect.objectContaining({
      turnEffect: "command-only",
      effectLabel: "instant — nothing sent to the AI",
      safetyLabel: "Runs through the governed sandbox and approval policy"
    }));
    const checksAndWork = parsed.home.sections.find((section) => section.title === "Checks and Work")?.commands.map((row) => row.name);
    expect(checksAndWork).toEqual(expect.arrayContaining(["/workflows", "/todos"]));
    const checksAndWorkDisplay = parsed.home.sections.find((section) => section.title === "Checks and Work")?.commands.map((row) => row.displayCommand);
    expect(checksAndWorkDisplay).toEqual(expect.arrayContaining(["/workflows --json", "/todos --json"]));
    const review = parsed.home.sections.find((section) => section.title === "Checks and Work")?.commands.find((row) => row.name === "/review");
    expect(review).toEqual(expect.objectContaining({
      category: "workflow",
      turnEffect: "model-turn",
      effectLabel: "asks the AI",
      safetyLabel: "Starts a model turn"
    }));
    expect(parsed.home.effectLabels).toEqual(expect.arrayContaining([
      { id: "command-only", label: "instant — nothing sent to the AI", safetyLabel: "No model turn", startsModelTurn: false },
      { id: "model-turn", label: "asks the AI", safetyLabel: "Starts a model turn", startsModelTurn: true },
      { id: "model-workflow", label: "runs an AI workflow", safetyLabel: "Starts a model-backed workflow", startsModelTurn: true }
    ]));
  });

  it("preserves nearest-command suggestions for unknown slash input", () => {
    const human = renderUnknownSlashCommand("/statz");
    expect(human).toContain("Unknown slash command: /statz");
    expect(human).toContain("/status");
    expect(human).toContain("Type /help to see all commands.");

    const parsed = parseJson<{
      commandError: {
        protocol: string;
        reason: string;
        token: string;
        suggestions: Array<{ name: string }>;
        next: { help: string; commandsJson: string };
      };
    }>(renderUnknownSlashCommand("/statz", [], { json: true }));
    expect(parsed.commandError).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-error/v0",
      reason: "unknown-command",
      token: "/statz",
      next: {
        help: "/help statz",
        commandsJson: "/commands statz --json"
      }
    }));
    expect(parsed.commandError.suggestions.map((entry) => entry.name)).toContain("/status");
  });

  it("fills did-you-mean suggestions for a near-miss typo (edit distance / prefix)", () => {
    const human = renderUnknownSlashCommand("/verbos");
    expect(human).toContain("Unknown slash command: /verbos");
    expect(human).toContain("/verbose");

    const parsed = parseJson<{
      commandError: { reason: string; suggestions: Array<{ name: string }> };
    }>(renderUnknownSlashCommand("/verbos", [], { json: true }));
    expect(parsed.commandError.reason).toBe("unknown-command");
    expect(parsed.commandError.suggestions.length).toBeGreaterThan(0);
    expect(parsed.commandError.suggestions.map((entry) => entry.name)).toContain("/verbose");
  });

  it("suggests commands for adjacent-transposition typos", () => {
    const hlep = renderUnknownSlashCommand("/hlep");
    expect(hlep).toContain("Unknown slash command: /hlep");
    expect(hlep).toContain("Did you mean:");
    expect(hlep).toContain("/help");

    const modle = renderUnknownSlashCommand("/modle");
    expect(modle).toContain("Did you mean:");
    expect(modle).toContain("/model");
  });

  it("prints one plain line when no similar command exists", () => {
    const human = renderUnknownSlashCommand("/zzqqxx");
    expect(human.trim()).toBe("Unknown command /zzqqxx — /help lists commands.");
    expect(human).not.toContain("Did you mean:");
    expect(human).not.toContain("no similar command found");
  });

  it("explains hidden hosted-backend commands without adding them to discovery", () => {
    const human = renderUnknownSlashCommand("/ultraplan release plan");
    expect(human).toContain("Command not run: /ultraplan needs hosted backend support");
    expect(human).toContain("Status: not available in this release; compatibility inventory only");
    expect(human).toContain("Requested args preserved for you: release plan");
    expect(human).toContain("/plan <goal>");
    expect(human).toContain("Inspect: /platforms ultraplan --json");
    expect(human).toContain("No model turn was started.");

	    const remoteEnv = renderUnknownSlashCommand("/remote-env");
	    expect(remoteEnv).toContain("Command not run: /remote-env needs hosted backend support");
	    expect(remoteEnv).toContain("Inspect: /platforms remote-env --json");
	    expect(remoteEnv).toContain("/setup verify --json");

		    const messagingSetup = renderUnknownSlashCommand("/messaging-setup");
		    expect(messagingSetup).toContain("Command not run: /messaging-setup needs external integration setup");
		    expect(messagingSetup).toContain("Inspect: /platforms messaging-setup --json");
		    expect(messagingSetup).toContain("/notifications --json");
		    expect(messagingSetup).not.toContain("/connect messaging --json");

    const parsed = parseJson<{
      commandError: {
        protocol: string;
        token: string;
        reason: string;
        args: string;
        availability: { status: string; requiresHostedBackend: boolean; registered: boolean; discoverableInCommands: boolean };
        alternatives: Array<{ command: string }>;
        next: { inspect: string; commandsJson: string };
      };
    }>(renderUnknownSlashCommand("/proactive 5m inspect CI", [], { json: true }));
    expect(parsed.commandError).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-error/v0",
      token: "/proactive",
      reason: "hosted-backend-unavailable",
      args: "5m inspect CI",
      availability: expect.objectContaining({
        status: "not-available",
        requiresHostedBackend: true,
        registered: false,
        discoverableInCommands: false
      }),
      next: {
        inspect: "/platforms loop --json",
        commandsJson: "/commands --json"
      }
    }));
    expect(parsed.commandError.alternatives).toEqual(expect.arrayContaining([
      { command: "/goal <condition>" },
      { command: "/tasks --json" }
    ]));
	    expect(commandPaletteRecords().map((record) => record.name)).not.toEqual(expect.arrayContaining([
	      "/ultraplan",
	      "/remote-env",
	      "/messaging-setup",
	      "/install-github-app",
	      "/proactive"
	    ]));
  });

  it("keeps /commands --json curated while preserving full reference access and high-priority aliases", () => {
    const curated = parseJson<{
      commands: {
        count: number;
        total: number;
        commandCenter: {
          protocol: string;
          sourceCommand: string;
          status: string;
          nextCommand: string;
          primaryPath: Array<{ label: string; command: string }>;
          componentAuditCommands: string[];
          backendBoundary: { status: string; allowedWhen: string; hiddenExamples: string[] };
          safety: Record<string, boolean>;
        };
        coverage: {
          status: string;
          inventory: { total: number; visible: number };
          learnability: {
            protocol: string;
            releaseGate: string;
            status: string;
            criteria: Array<{ id: string; total: number; passed: number; missing: string[] }>;
          };
          execution: {
            protocol: string;
            releaseGate: string;
            commandOnly: { commands: number; scenarios: number };
            modelBacked: {
              commands: number;
              scenarios: number;
              receiptValidated: { commands: number; scenarios: number; protocols: string[] };
              missing: string[];
              nativeOnly: string[];
            };
            invalidArguments: { commands: number; scenarios: number; families: string[]; missing: string[] };
            workflowCockpit: { commands: number; scenarios: number; families: string[]; missing: string[] };
            jsonReceipts: { commands: number; scenarios: number; families: string[]; missing: string[] };
            excludedNativeControls: string[];
            excludedModelBacked: string[];
          };
        };
        tabs: {
          protocol: string;
          outcomes: Array<{
            id: string;
            label: string;
            detail: string;
            total: number;
            visible: number;
            commands: string[];
            examples: string[];
            safeNext: string[];
            filterCommand: string;
          }>;
          categories: Array<{ id: string; label: string; total: number; visible: number; filterCommand: string }>;
          effects: Array<{ id: string; label: string; total: number; visible: number; filterCommand: string }>;
          next: string[];
        };
        rows: Array<{ name: string; aliases: string[] }>;
      };
    }>(renderCommandPalette([], { json: true }));
    const curatedNames = curated.commands.rows.map((row) => row.name);

    expect(curated.commands.count).toBeLessThan(curated.commands.total);
    expect(curated.commands.coverage).toEqual(expect.objectContaining({
      status: "filtered",
      inventory: {
        total: curated.commands.total,
        visible: curated.commands.count
      }
    }));
    expect(curated.commands.coverage.learnability).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-learnability-coverage/v0",
      releaseGate: "REL2-slash-command-learning",
      status: "complete"
    }));
    expect(curated.commands.coverage.execution).toEqual(expect.objectContaining({
      protocol: "omega-chat-slash-command-execution-coverage/v0",
      releaseGate: "REL2-slash-command-execution"
    }));
    expect(curated.commands.coverage.execution.commandOnly.scenarios).toBeGreaterThan(
      curated.commands.coverage.execution.commandOnly.commands
    );
    expect(curated.commands.coverage.execution.modelBacked).toEqual(expect.objectContaining({
      missing: []
    }));
    expect(curated.commands.coverage.execution.modelBacked.commands).toBeGreaterThan(0);
    expect(curated.commands.coverage.execution.modelBacked.scenarios).toBeGreaterThan(0);
    expect(curated.commands.coverage.execution.modelBacked.receiptValidated).toEqual({
      commands: 0,
      scenarios: 0,
      protocols: []
    });
    expect(curated.commands.coverage.execution.invalidArguments).toEqual(expect.objectContaining({
      missing: expect.arrayContaining(["/task-tree"])
    }));
    expect(curated.commands.coverage.execution.invalidArguments.commands).toBeGreaterThan(0);
    expect(curated.commands.coverage.execution.invalidArguments.scenarios).toBeGreaterThan(0);
    expect(curated.commands.coverage.execution.invalidArguments.families).toEqual(expect.arrayContaining(["inspect", "queue", "terminal"]));
    expect(curated.commands.coverage.execution.workflowCockpit).toEqual(expect.objectContaining({
      missing: expect.arrayContaining(["/task-tree"])
    }));
    expect(curated.commands.coverage.execution.workflowCockpit.commands).toBeGreaterThan(0);
    expect(curated.commands.coverage.execution.workflowCockpit.scenarios).toBeGreaterThan(0);
    expect(curated.commands.coverage.execution.workflowCockpit.families).toEqual(expect.arrayContaining(["inspect", "terminal"]));
    expect(curated.commands.coverage.execution.jsonReceipts).toEqual(expect.objectContaining({
      missing: expect.arrayContaining(["/task-tree"])
    }));
    expect(curated.commands.coverage.execution.jsonReceipts.commands).toBeGreaterThan(0);
    expect(curated.commands.coverage.execution.jsonReceipts.scenarios).toBeGreaterThan(0);
    expect(curated.commands.coverage.execution.jsonReceipts.families).toEqual(expect.arrayContaining(["inspect", "terminal", "queue"]));
    expect(curated.commands.coverage.execution.excludedNativeControls).toEqual([]);
    expect(curated.commands.coverage.execution.excludedModelBacked).toEqual(expect.arrayContaining(["/review"]));
    expect(curated.commands.coverage.learnability.criteria.map((criterion) => criterion.id)).toEqual([
      "category",
      "usage",
      "turn-effect",
      "safety",
      "preview-card",
      "try-example",
      "safe-next"
    ]);
    for (const criterion of curated.commands.coverage.learnability.criteria) {
      expect(criterion.passed).toBe(criterion.total);
      expect(criterion.missing).toEqual([]);
    }
    expect(curated.commands.tabs.protocol).toBe("omega-chat-command-tabs/v0");
    expect(curated.commands.tabs.outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "route",
        label: "Route",
        detail: "direct answer, full Omega task tree, fixed society, or elastic society execution",
        commands: expect.arrayContaining(["/workflow"]),
        examples: expect.arrayContaining(["/workflow organism", "/workflow elastic"]),
        safeNext: expect.arrayContaining(["/task-tree --json", "/route last --json"]),
        filterCommand: "/commands route --json"
      }),
      expect.objectContaining({
        id: "connect",
        label: "Connect",
        filterCommand: "/commands connect --json"
      })
    ]));
    expect(curated.commands.tabs.categories).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "workflow", label: "Workflow and Code", filterCommand: "/commands --category workflow --json" })
    ]));
    expect(curated.commands.tabs.effects).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "model-turn", label: "asks the AI", filterCommand: "/commands --effect model-turn --json" })
    ]));
    expect(curated.commands.tabs.next).toEqual(expect.arrayContaining([
      "/commands route --json",
      "/commands --category workflow --json",
      "/help <command>"
    ]));
    const routeFiltered = parseJson<{
      commands: {
        query: string;
        outcome: { id: string; label: string };
        count: number;
        coverage: {
          status: string;
          filters: {
            query: string;
            outcome: { id: string; label: string };
          };
        };
        tabs: {
          outcomes: Array<{ id: string; total: number; visible: number }>;
        };
        rows: Array<{
          name: string;
          aliases: string[];
          learning: {
            coach: { goal: string; action: string; usage: string; next?: string };
            rows: Array<{ label: string; value: string }>;
          };
        }>;
      };
    }>(renderCommandPalette([], { json: true, query: "route" }));
    expect(routeFiltered.commands).toEqual(expect.objectContaining({
      query: "route",
      outcome: { id: "route", label: "Route" },
      count: 2
    }));
    expect(routeFiltered.commands.coverage).toEqual(expect.objectContaining({
      status: "filtered",
      filters: expect.objectContaining({
        query: "route",
        outcome: { id: "route", label: "Route" }
      })
    }));
    expect(routeFiltered.commands.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "/route",
        learning: expect.objectContaining({
          coach: expect.objectContaining({
            goal: "Route: direct answer, full Omega task tree, fixed society, or elastic society execution",
            action: "select /route, then fill optional elastic/auto/direct/organism/society/last; optional --json"
          }),
          rows: expect.arrayContaining([
            expect.objectContaining({ label: "for", value: "Route: direct answer, full Omega task tree, fixed society, or elastic society execution" })
          ])
        })
      }),
      expect.objectContaining({
        name: "/workflow",
        learning: expect.objectContaining({
          coach: expect.objectContaining({
            goal: "Route: direct answer, full Omega task tree, fixed society, or elastic society execution",
            action: "select /workflow, then fill optional context-diff/m1/list; optional --json"
          }),
          rows: expect.arrayContaining([
            expect.objectContaining({ label: "for", value: "Route: direct answer, full Omega task tree, fixed society, or elastic society execution" })
          ])
        })
      })
    ]));
    expect(routeFiltered.commands.rows.map((row) => row.name)).not.toContain("/workflows");
    expect(routeFiltered.commands.rows.map((row) => row.name)).not.toContain("/connect");
    expect(routeFiltered.commands.tabs.outcomes.find((tab) => tab.id === "route")).toEqual(expect.objectContaining({
      total: 2,
      visible: 2
    }));
    expect(routeFiltered.commands.tabs.outcomes.find((tab) => tab.id === "connect")).toEqual(expect.objectContaining({
      visible: 0
    }));
    const routeHuman = renderCommandPalette([], { query: "route" });
    expect(routeHuman).toContain("Route commands:");
    expect(routeHuman).toContain("/route");
    expect(routeHuman).toContain("/workflow");
    expect(routeHuman).not.toContain("/workflows");
    const exactRoute = parseJson<{
      commands: {
        outcome?: { id: string; label: string };
        rows: Array<{ name: string }>;
      };
    }>(renderCommandPalette([], { json: true, query: "/route" }));
    expect(exactRoute.commands.outcome).toBeUndefined();
    expect(exactRoute.commands.rows.map((row) => row.name)).toEqual(["/route"]);
    const exactWorkflow = parseJson<{
      commands: {
        outcome?: { id: string; label: string };
        rows: Array<{ name: string }>;
      };
    }>(renderCommandPalette([], { json: true, query: "/workflow" }));
    expect(exactWorkflow.commands.outcome).toBeUndefined();
    expect(exactWorkflow.commands.rows.map((row) => row.name)).toEqual(["/workflow"]);
    expect(curated.commands.commandCenter).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-center/v0",
      sourceCommand: "/commands --json",
      status: "release-first",
      nextCommand: "/instructions --json",
      componentAuditCommands: CHAT_FRAMEWORK_ORGAN_COMMANDS,
      backendBoundary: expect.objectContaining({
        status: "hidden-by-default",
        allowedWhen: "explicit-receipt-or-provider-setup",
        hiddenExamples: expect.arrayContaining(["/cloud", "/advisor", "/messaging-setup"])
      }),
      safety: expect.objectContaining({
        commandOnly: true,
        localChatLayerOnly: true,
        runsShell: false,
        liveNetwork: false,
        writes: false
      })
    }));
    expect(curated.commands.commandCenter.primaryPath.map((stage) => `${stage.label}:${stage.command}`)).toEqual([
      "first-run setup:/instructions --json",
      "live status:/now --json",
      "component audit:/components --json",
      "manual handoff:/copy-context --json",
      "release readiness:/release checklist --json",
      "actions:/actions --json"
    ]);
    expect(curatedNames.slice(0, 10)).toEqual([
      "/home",
      "/now",
      "/quickstart",
      "/help",
      "/actions",
      "/setup",
      "/components",
      "/activity",
      "/release",
      "/dogfood"
    ]);
    expect(curatedNames).toEqual(expect.arrayContaining([
      "/terminal-setup",
      "/statusline",
      "/connect",
      "/channels",
      "/notifications",
      "/capabilities",
      "/tools",
      "/mcp",
      "/permissions",
      "/handoff"
    ]));
    expect(curatedNames).not.toEqual(expect.arrayContaining([
      "/setup-bedrock",
      "/claude-api",
      "/privacy-settings",
      "/desktop",
      "/remote-control"
    ]));

    const full = parseJson<{
      commands: {
        count: number;
        total: number;
        coverage: {
          status: string;
          learnability: {
            releaseGate: string;
            status: string;
            criteria: Array<{ total: number; passed: number; missing: string[] }>;
          };
          execution: {
            releaseGate: string;
            commandOnly: { commands: number; scenarios: number };
            modelBacked: {
              commands: number;
              scenarios: number;
              receiptValidated: { commands: number; scenarios: number; protocols: string[] };
              missing: string[];
              nativeOnly: string[];
            };
            invalidArguments: { commands: number; scenarios: number; families: string[]; missing: string[] };
            workflowCockpit: { commands: number; scenarios: number; families: string[]; missing: string[] };
            jsonReceipts: { commands: number; scenarios: number; families: string[]; missing: string[] };
            excludedNativeControls: string[];
            excludedModelBacked: string[];
          };
        };
        rows: Array<{ name: string; aliases: string[] }>;
      };
    }>(renderCommandPalette([], { json: true, showAll: true }));
    const fullNames = full.commands.rows.map((row) => row.name);
    expect(full.commands.count).toBe(full.commands.total);
    expect(full.commands.coverage.status).toBe("complete");
    expect(full.commands.coverage.learnability).toEqual(expect.objectContaining({
      releaseGate: "REL2-slash-command-learning",
      status: "complete"
    }));
    expect(full.commands.coverage.execution).toEqual(expect.objectContaining({
      releaseGate: "REL2-slash-command-execution"
    }));
    expect(full.commands.coverage.execution.commandOnly.commands).toBeGreaterThan(80);
    expect(full.commands.coverage.execution.commandOnly.scenarios).toBeGreaterThan(
      full.commands.coverage.execution.commandOnly.commands
    );
    expect(full.commands.coverage.execution.modelBacked).toEqual(expect.objectContaining({
      missing: [],
      nativeOnly: expect.arrayContaining(["/correct"])
    }));
    expect(full.commands.coverage.execution.modelBacked.commands).toBeGreaterThan(10);
    expect(full.commands.coverage.execution.modelBacked.scenarios).toBeGreaterThan(18);
    expect(full.commands.coverage.execution.modelBacked.receiptValidated).toEqual(expect.objectContaining({
      commands: expect.any(Number),
      scenarios: expect.any(Number),
      protocols: expect.arrayContaining([
        "omega-chat-background-lane/v0",
        "omega-chat-delegate/v0",
        "omega-chat-task-tree-operator-drive/v0",
        "omega-chat-task-tree-operator-run/v0"
      ])
    }));
    expect(full.commands.coverage.execution.modelBacked.receiptValidated.commands).toBeGreaterThan(4);
    expect(full.commands.coverage.execution.modelBacked.receiptValidated.scenarios).toBeGreaterThan(5);
    expect(full.commands.coverage.execution.invalidArguments).toEqual(expect.objectContaining({
      missing: [],
      families: expect.arrayContaining([
        "core",
        "inspect",
        "queue",
        "session",
        "diff",
        "process",
        "terminal",
        "capability",
        "context",
        "memory",
        "model",
        "realtime",
        "workflow",
        "recovery",
        "task-distribution",
        "society",
        "delivery",
        "handoff",
        "operator",
        "safety"
      ])
    }));
    expect(full.commands.coverage.execution.invalidArguments.commands).toBeGreaterThan(40);
    expect(full.commands.coverage.execution.invalidArguments.scenarios).toBeGreaterThan(55);
    expect(full.commands.coverage.execution.workflowCockpit).toEqual(expect.objectContaining({
      missing: [],
      families: expect.arrayContaining([
        "inspect",
        "terminal",
        "capability",
        "context",
        "memory",
        "workflow",
        "recovery",
        "task-distribution",
        "society",
        "session",
        "delivery",
        "process"
      ])
    }));
    expect(full.commands.coverage.execution.workflowCockpit.commands).toBeGreaterThan(20);
    expect(full.commands.coverage.execution.workflowCockpit.scenarios).toBeGreaterThan(20);
    expect(full.commands.coverage.execution.jsonReceipts).toEqual(expect.objectContaining({
      missing: [],
      families: expect.arrayContaining([
        "core",
        "setup",
        "readiness",
        "release",
        "session",
        "diff",
        "inspect",
        "queue",
        "terminal",
        "capability",
        "context",
        "memory",
        "model",
        "cost",
        "realtime",
        "workflow",
        "recovery",
        "task-distribution",
        "society",
        "delivery",
        "handoff",
        "operator",
        "safety"
      ])
    }));
    // TUI-B09: 80 since the retired commands left the full listing (their --json receipts still run).
    expect(full.commands.coverage.execution.jsonReceipts.commands).toBeGreaterThan(79);
    expect(full.commands.coverage.execution.jsonReceipts.scenarios).toBeGreaterThan(113);
    expect(full.commands.coverage.execution.excludedNativeControls).toEqual(expect.arrayContaining(["/stop", "/cancel", "/exit", "/quit", ":q"]));
    expect(full.commands.coverage.execution.excludedModelBacked).toEqual(expect.arrayContaining(["/review", "/correct", "/task-tree"]));
    for (const criterion of full.commands.coverage.learnability.criteria) {
      expect(criterion.passed).toBe(criterion.total);
      expect(criterion.missing).toEqual([]);
    }
    // TUI-B09 (X19): retired commands are not in the full reference either; the maintainer ones are, here,
    // because this block sets OMEGA_MAINTAINER=1.
    for (const retired of ["/setup-bedrock", "/claude-api", "/privacy-settings", "/desktop", "/teleport", "/remote-control", "/mobile", "/remote"]) {
      expect(fullNames).not.toContain(retired);
    }
    expect(fullNames).toEqual(expect.arrayContaining(["/release", "/readiness", "/components", "/platforms"]));

    for (const [alias, canonicalName] of [
      ["/start", "/quickstart"],
      ["/today", "/now"],
      ["/onboarding", "/setup"],
      ["/shell-setup", "/terminal-setup"],
      ["/signin", "/login"],
      ["/report-bug", "/bug"],
      ["/style", "/output-style"],
      ["/reliability", "/health"]
    ] as const) {
      const detail = parseJson<{
        commands: { rows: Array<{ name: string; aliases: string[] }> };
      }>(renderCommandPalette([], { json: true, query: alias }));
      expect(detail.commands.rows).toEqual([
        expect.objectContaining({
          name: canonicalName,
          aliases: expect.arrayContaining([alias])
        })
      ]);
    }

    expect(CHAT_TERMINAL_COMMAND_REFERENCE).toEqual(expect.objectContaining({
      guideCommands: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json"],
      handoffCommands: ["/copy-context --json", "/handoff --json", "/sessions --json", "/channels --json", "/notifications --json"],
      safeNextCommands: ["/terminal-setup --json", "/commands --category operator --json", "/help operator"]
    }));
  });

  it("exposes actionable detail fields for daily-driver command JSON cards", () => {
    for (const [query, canonicalName] of ACTIONABLE_COMMAND_DETAILS) {
      const parsed = parseJson<{
        commands: {
          rows: Array<{
            name: string;
            examples?: string[];
            safeNext?: string[];
            nextSteps?: string[];
            safety?: string[];
            notes?: string[];
          }>;
        };
      }>(renderCommandPalette([], { json: true, query }));

      expect(parsed.commands.rows).toHaveLength(1);
      expect(parsed.commands.rows[0]).toEqual(expect.objectContaining({
        name: canonicalName,
        examples: expect.any(Array),
        safeNext: expect.any(Array),
        nextSteps: expect.any(Array),
        safety: expect.any(Array),
        notes: expect.any(Array)
      }));
      expect(parsed.commands.rows[0]?.examples?.length).toBeGreaterThan(0);
      expect(parsed.commands.rows[0]?.safeNext?.length).toBeGreaterThan(0);
      expect(parsed.commands.rows[0]?.nextSteps?.length).toBeGreaterThan(0);
      expect(parsed.commands.rows[0]?.safety?.length).toBeGreaterThan(0);
      expect(parsed.commands.rows[0]?.notes?.length).toBeGreaterThan(0);
    }
  });

  it("shares slash-menu learning rows through command JSON cards and human detail", () => {
    const parsed = parseJson<{
      commands: {
        rows: Array<{
          name: string;
          effectLabel: string;
          safetyLabel: string;
          learning: {
            rows: Array<{ label: string; value: string }>;
          };
        }>;
      };
    }>(renderCommandPalette([], { json: true, query: "/run" }));

    expect(parsed.commands.rows).toHaveLength(1);
    expect(parsed.commands.rows[0]).toEqual(expect.objectContaining({
      name: "/run",
      effectLabel: "instant — nothing sent to the AI",
      safetyLabel: "Runs through the governed sandbox and approval policy",
      learning: expect.objectContaining({
        rows: expect.arrayContaining([
          expect.objectContaining({ label: "for", value: "Build: implement, review, test, and inspect changes" }),
          expect.objectContaining({ label: "press", value: "choose it; keep typing the values it asks for" }),
          expect.objectContaining({ label: "type", value: "/run <command>" }),
          expect.objectContaining({ label: "args", value: "required command" })
        ])
      })
    }));

    const human = renderCommandPalette([], { query: "/run" });
    expect(human).toContain("usage  /run <command>");
    expect(human).toContain("instant — nothing sent to the AI");
  });

  it("keeps Codex/Claude-style chat command metadata discoverable and deterministic", () => {
    const rowsByName = new Map(commandPaletteRecords().map((row) => [row.name, row]));

    for (const [name, usage, category, turnEffect] of [
      ["/permissions", "/permissions [queue|grants|rules] [--json] | /permissions revoke <id> [--json]", "setup", "command-only"],
      ["/sandbox-add-read-dir", "/sandbox-add-read-dir <path> [--json] | /add-dir <path> [--json]", "setup", "command-only"],
      ["/approve", "/approve [list|revoke <prefix>|clear|<command-prefix>] [--json]", "setup", "command-only"],
      ["/archive", "/archive [--json]", "session", "command-only"],
      ["/delete", "/delete confirm [--json]", "session", "command-only"],
      ["/import", "/import <path|status|claude|codex|agents> [--json]", "context", "model-turn"],
      ["/security-review", "/security-review [scope] [--json]", "workflow", "model-turn"],
      ["/simplify", "/simplify [target] [--json]", "workflow", "model-turn"],
      ["/apps", "/apps [--json]", "capabilities", "command-only"],
      ["/plugins", "/plugins [--json]", "capabilities", "command-only"],
      ["/hooks", "/hooks [--json]", "capabilities", "command-only"],
      ["/skills", "/skills [--json]", "capabilities", "command-only"],
      ["/ide", "/ide [--json]", "capabilities", "command-only"],
      ["/feedback", "/feedback <note> [--json]", "operator", "command-only"],
      ["/share", "/share [list | revoke <id>] [--json]", "session", "command-only"],
      ["/logout", "/logout [provider] [--json] | /signout [provider] [--json]", "setup", "command-only"]
    ] as const) {
      expect(rowsByName.get(name), `${name} metadata`).toEqual(expect.objectContaining({
        name,
        usage,
        acceptsArgs: true,
        category,
        turnEffect
      }));
    }

    expect(rowsByName.get("/memory")).toEqual(expect.objectContaining({
      aliases: expect.arrayContaining(["/memories"]),
      usage: expect.stringContaining("/memories [search <query>|ops <id>|conflicts|conflict policy] [--json]"),
      acceptsArgs: true,
      category: "memory",
      turnEffect: "command-only"
    }));
    expect(rowsByName.get("/sandbox-add-read-dir")?.aliases).toEqual(expect.arrayContaining(["/add-dir"]));
    expect(rowsByName.get("/feedback")?.aliases).not.toContain("/share");
    expect(rowsByName.get("/logout")?.aliases).toEqual(expect.arrayContaining(["/signout"]));

    const memoriesDetail = renderCommandPalette([], { query: "/memories" });
    expect(memoriesDetail).toContain("/memory — ");
    expect(memoriesDetail).toContain("also   /memories");
    expect(memoriesDetail).toContain("instant — nothing sent to the AI");

    const shareDetail = renderCommandPalette([], { query: "/share" });
    expect(shareDetail).toContain("/share — ");
    expect(shareDetail).not.toContain("also   /share");

    const logoutDetail = renderCommandPalette([], { query: "/signout" });
    expect(logoutDetail).toContain("/logout — ");
    expect(logoutDetail).toContain("also   /signout");
    expect(logoutDetail).toContain("instant — nothing sent to the AI");
  });

  it("renders compact detail cards only for exact command help", () => {
    const runDetail = renderCommandPalette([], { query: "/run" });
    expect(runDetail).toContain("/run — ");
    expect(runDetail).toContain("usage  /run <command>");
    expect(runDetail).toContain("try    /run git status --short");
    expect(runDetail).toContain("next   /permissions queue --json");
    expect(runDetail).toContain("instant — nothing sent to the AI");
    // Compact: the card stays within six content lines.
    expect(runDetail.split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(6);

    const diffDetail = renderCommandPalette([], { query: "/diff" });
    expect(diffDetail).toContain("/diff — ");
    expect(diffDetail).toContain("instant — nothing sent to the AI");

    const mentionDetail = renderCommandPalette([], { query: "/mention" });
    expect(mentionDetail).toContain("/mention — ");

    const historyDetail = renderCommandPalette([], { query: "/search" });
    expect(historyDetail).toContain("/history — ");
    expect(historyDetail).toContain("also   /transcript, /search, /find");

    const retryDetail = renderCommandPalette([], { query: "/again" });
    expect(retryDetail).toContain("/retry — ");
    expect(retryDetail).toContain("also   /again, /rerun, /regenerate");
    expect(retryDetail).toContain("asks the AI");

    const lastDetail = renderCommandPalette([], { query: "/response" });
    expect(lastDetail).toContain("/last — ");
    expect(lastDetail).toContain("also   /last-reply, /response, /answer");
    expect(lastDetail).toContain("instant — nothing sent to the AI");

    const verboseDetail = renderCommandPalette([], { query: "/details" });
    expect(verboseDetail).toContain("/verbose — ");
    expect(verboseDetail).toContain("also   /details");
    expect(verboseDetail).toContain("instant — nothing sent to the AI");

    const sandboxDetail = renderCommandPalette([], { query: "/sandbox" });
    expect(sandboxDetail).toContain("/sandbox — ");
    expect(sandboxDetail).toContain("try    /sandbox --json");

    const addDirDetail = renderCommandPalette([], { query: "/add-dir" });
    expect(addDirDetail).toContain("/sandbox-add-read-dir — ");
    expect(addDirDetail).toContain("also   /add-dir");
    expect(addDirDetail).toContain("usage  /sandbox-add-read-dir <path> [--json] | /add-dir <path> [--json]");

    const quotedRunDetail = renderCommandPalette([], { query: '"/run"' });
    expect(quotedRunDetail).toContain("/run — ");

    const palette = renderCommandPalette();
    expect(palette).toContain("Omega chat help:");
    expect(palette).toContain("Outcome tabs:");
    expect(palette).toContain("Route ");
    expect(palette).toContain("Connect ");
    expect(palette).toContain("/commands --all");
    expect(palette).not.toContain("Commands:");
    expect(palette).not.toContain("/desktop");
    expect(palette).not.toContain("Examples: /run git status --short");
    expect(palette).not.toContain("Safe next: /permissions queue --json");

    // TUI-B09 (FR-10): /help all names each command once with its summary. No outcome tabs, tab filters or
    // release-proof protocol lines; the retired continuation stubs (/desktop, /remote-control) are not listed.
    const fullPalette = renderCommandPalette([], { showAll: true });
    expect(fullPalette).toContain("Commands:");
    expect(fullPalette).not.toContain("Outcome tabs:");
    expect(fullPalette).not.toContain("Tab filters:");
    expect(fullPalette).not.toContain("Release proof:");
    expect(fullPalette).not.toContain("/desktop");
    expect(fullPalette).not.toContain("/remote-control");
    expect(fullPalette).not.toContain("(aliases:");
  });

  it("puts the first releasable chat-layer inspection path in the cheatsheet", () => {
    const human = renderCommandCheatsheet();

    expect(human).toContain("Start Here: move through the local command guide loop: home, quickstart, inventory, search, and after-turn actions");
    expect(human).toContain("/home  ->  /now --json  ->  /quickstart  ->  /commands --json  ->  /help <query>  ->  /actions --json");
    expect(human).toContain("Current Readiness: read the local readiness strip, then jump to setup, context, work, release proof, or handoff");
    expect(human).toContain("/now --json  ->  /home  ->  /setup next --json  ->  /context next --json  ->  /workflows --json  ->  /release checklist --json  ->  /copy-context --json");
    expect(human).toContain("Release Today: ship the terminal chat baseline without exposing backend-only promises");
    expect(human).toContain(RELEASE_TODAY_TERMINAL_CHAT_PATH.join("  ->  "));
    expect(human).toContain("PM Priority: build and verify in order: first-run setup, live status, component audit, manual handoff, release readiness, then actions");
    expect(human).toContain("/instructions --json  ->  /components --json  ->  /activity --json  ->  /commands --json  ->  /release checklist --json");
    expect(human).toContain("Messaging Handoff: package context for manual paste, create durable handoff, then inspect channel and notification posture");
    expect(human).toContain("/home  ->  /copy-context --json  ->  /handoff --json  ->  /channels --json  ->  /notifications --json");
    expect(human).toContain("Release Phase: inspect first releasable chat-layer release status, verification proof contract, checklist, safe runner, persisted evidence, read-only package verdict, package proof, package evidence, release notes, components, framework, readiness, progress, and blockers");
    expect(human).toContain(FIRST_RELEASABLE_INSPECTION_PATH.join("  ->  "));
    expect(human).toContain("Local Components: inspect shipped local components, tools, MCP receipts, prompts, and permissions without a model turn");
    expect(human).toContain(FRAMEWORK_INTEGRATION_INSPECTION_PATH.join("  ->  "));
    expect(human).not.toContain("Bridge Receipts:");
      expect(human).toContain("Release Shortcuts: open the M-1 first releasable chat-layer release status aliases for run, evidence, package, package-proof, package-evidence, and notes receipts");
      expect(human).toContain(RELEASE_STATUS_SHORTCUTS.join("  ->  "));
    expect(human).toContain("Do Work: ask, implement, review, run commands, inspect diffs, and recover edits");
    expect(human).toContain("/workflows --json  ->  /todos --json");
      expect(human).toContain("/history [query]");
      expect(human).toContain("/retry");
    expect(human).toContain("/last");
      expect(human).toContain("proof: /release --json -> release.verification (omega-chat-m1-release-verification/v0)");
    expect(human).toContain("run: /release run --json -> releaseRun (omega-chat-m1-release-run/v0)");
    expect(human).toContain("evidence: /release evidence --json -> releaseRunArtifact (omega-chat-m1-release-run-artifact-inspection/v0)");
    expect(human).toContain("package: /release package --json -> releasePackage (omega-chat-m1-release-package/v0)");
    expect(human).toContain("package proof: /release package-proof --json -> releasePackageProof (omega-chat-m1-release-package-proof/v0)");
    expect(human).toContain("package evidence: /release package-evidence --json -> releasePackageProofArtifact (omega-chat-m1-release-package-proof-artifact-inspection/v0)");
    expect(human).toContain("notes: /release notes --json -> releaseNotes (omega-chat-m1-release-notes/v0)");
    expect(human).toContain("sequence: /release package --json -> releasePackage.finalSequence (omega-chat-m1-release-package-sequence/v0)");
    expect(human).toContain("handoff package: /release --json -> release.handoffPackage (omega-chat-m1-release-handoff-package/v0)");
    expect(human.toLowerCase()).not.toContain("v1 complete");

    const parsed = parseJson<{
      cheatsheet: {
        sections: Array<{ title: string; intent: string; commands: string[] }>;
      };
    }>(renderCommandCheatsheet({ json: true }));
    expect(parsed.cheatsheet.sections.find((section) => section.title === "Do Work")).toEqual(expect.objectContaining({
      commands: expect.arrayContaining(["/workflows --json", "/todos --json"])
    }));
    expect(parsed.cheatsheet.sections).toEqual(expect.arrayContaining([
      expect.objectContaining({
        title: "Start Here",
        intent: "move through the local command guide loop: home, quickstart, inventory, search, and after-turn actions",
        commands: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json"]
      }),
      expect.objectContaining({
        title: "Current Readiness",
        intent: "read the local readiness strip, then jump to setup, context, work, release proof, or handoff",
        commands: ["/now --json", "/home", "/setup next --json", "/context next --json", "/workflows --json", "/release checklist --json", "/copy-context --json"]
      }),
      expect.objectContaining({
        title: "Release Today",
        intent: "ship the terminal chat baseline without exposing backend-only promises",
        commands: RELEASE_TODAY_TERMINAL_CHAT_PATH
      }),
      expect.objectContaining({
        title: "PM Priority",
        intent: "build and verify in order: first-run setup, live status, component audit, manual handoff, release readiness, then actions",
        commands: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"]
      }),
      expect.objectContaining({
        title: "Messaging Handoff",
        intent: "package context for manual paste, create durable handoff, then inspect channel and notification posture",
        commands: ["/home", "/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
      }),
      expect.objectContaining({
        title: "Release Phase",
        intent: "inspect first releasable chat-layer release status, verification proof contract, checklist, safe runner, persisted evidence, read-only package verdict, package proof, package evidence, release notes, components, framework, readiness, progress, and blockers",
        commands: FIRST_RELEASABLE_INSPECTION_PATH
      }),
      expect.objectContaining({
        title: "Local Components",
        intent: "inspect shipped local components, tools, MCP receipts, prompts, and permissions without a model turn",
        commands: FRAMEWORK_INTEGRATION_INSPECTION_PATH
      }),
      expect.objectContaining({
        title: "Release Shortcuts",
        intent: "open the M-1 first releasable chat-layer release status aliases for run, evidence, package, package-proof, package-evidence, and notes receipts",
        commands: RELEASE_STATUS_SHORTCUTS
      })
    ]));
  });

  it("keeps the default quickstart compact and beginner-facing", () => {
    const human = renderCommandQuickstart();

    expect(human).toContain("Omega chat quickstart:");
    expect(human).toContain("Type what you want in plain words — Omega does the work.");
    expect(human).toContain("/init         scan this project");
    expect(human).toContain("/getstarted   set up a model");
    expect(human).toContain("/help         see all commands");
    expect(human.split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(5);
    // The release-engineering catalog stays behind --full / --json.
    expect(human).not.toContain("First five minutes:");
    expect(renderCommandQuickstart({ full: true })).toContain("Start Here: move through the local command guide loop");
  });

  it("marks the release inspection commands in /commands --json quickstart metadata", () => {
    const parsed = parseJson<{
      commands: {
        quickstart: {
          protocol: string;
          firstReleasableChatPhase: {
            phase: string;
            scope: string;
            modelTurn: boolean;
            commands: string[];
            visibleCommands: string[];
            releaseProof: typeof RELEASE_PROOF_METADATA;
          };
        };
        coverage: { next: string[] };
        rows: Array<{
          name: string;
          acceptsArgs: boolean;
          turnEffect: string;
          quickstart?: { phase: string; label: string; role: string; commands: string[]; releaseProof?: typeof RELEASE_PROOF_METADATA };
        }>;
      };
    }>(renderCommandPalette([], { json: true }));

    expect(parsed.commands.quickstart).toEqual({
      protocol: "omega-chat-command-quickstart/v0",
      firstReleasableChatPhase: expect.objectContaining({
        phase: "M-1",
        scope: "inspection-path",
        modelTurn: false,
        commands: FIRST_RELEASABLE_INSPECTION_PATH,
        visibleCommands: FIRST_RELEASABLE_INSPECTION_PATH,
        releaseProof: RELEASE_PROOF_METADATA
      })
    });
    expect(parsed.commands.coverage.next).toEqual(expect.arrayContaining([
      "/home",
      "/quickstart",
      "/commands --json",
      "/help <query>",
      "/actions --json"
    ]));

    const rowsByName = new Map(parsed.commands.rows.map((row) => [row.name, row]));
    for (const command of ["/release", "/components", "/framework", "/readiness", "/progress", "/blockers"]) {
      expect(rowsByName.get(command)?.quickstart).toEqual(expect.objectContaining({
        phase: "M-1",
        label: "First releasable chat-layer phase inspection path",
        commands: FIRST_RELEASABLE_INSPECTION_PATH
      }));
      expect(rowsByName.get(command)).toEqual(expect.objectContaining({
        acceptsArgs: true,
        turnEffect: "command-only"
      }));
    }
    expect(rowsByName.get("/release")?.quickstart?.role).toBe("release status, feature matrix, deployment readiness, checklist, run, persisted evidence, package verdict, package proof, package evidence, and notes proof contract");
    expect(rowsByName.get("/release")?.quickstart?.releaseProof).toEqual(RELEASE_PROOF_METADATA);
    expect(rowsByName.get("/components")?.quickstart?.role).toBe("component versions/routes inventory");
  });

  it("surfaces release proof and handoff package discovery through /help and /commands without a model turn", () => {
    // TUI-B09 (FR-10): the release-proof protocol lines left the human /help all; the --json record keeps them.
    const human = renderCommandPalette([], { showAll: true });
    expect(human).not.toContain("Release proof:");
    expect(human).not.toContain("Release package sequence:");
    expect(human).not.toContain("Release discovery is command-only");
    expect(human).toContain("/release ");

    // The human detail card is now compact; release metadata stays in the --json record below.
    const commandsDetail = renderCommandPalette([], { query: "/commands" });
    expect(commandsDetail).toContain("/help — ");
    expect(commandsDetail).toContain("also   /commands, /?");
    expect(commandsDetail).toContain("instant — nothing sent to the AI");

    const parsed = parseJson<{
      commands: {
        quickstart: {
          firstReleasableChatPhase: {
            modelTurn: boolean;
            releaseProof: typeof RELEASE_PROOF_METADATA;
          };
        };
        rows: Array<{ name: string; aliases: string[]; acceptsArgs: boolean; turnEffect: string }>;
      };
    }>(renderCommandPalette([], { json: true, query: "/commands" }));

    expect(parsed.commands.quickstart.firstReleasableChatPhase).toEqual(expect.objectContaining({
      modelTurn: false,
      releaseProof: RELEASE_PROOF_METADATA
    }));
    expect(parsed.commands.rows).toEqual([
      expect.objectContaining({
        name: "/help",
        aliases: expect.arrayContaining(["/commands", "/?"]),
        acceptsArgs: true,
        turnEffect: "command-only"
      })
    ]);
  });

  it("exposes the setup command reference through quickstart, cheatsheet JSON, and palette search", () => {
    const human = renderCommandCheatsheet();
    expect(human).toContain("setup reference: omega-chat-setup-command-reference/v0 -> /setup next --json | /onboarding --json | /onboard --json");
    expect(human).toContain("setup proof: /setup status --json | /setup next --json | /onboarding --json | /onboard --json");

    const cheatsheet = parseJson<{
      cheatsheet: {
        sections: Array<{ title: string; commands: string[]; setupReference?: typeof CHAT_SETUP_COMMAND_REFERENCE }>;
      };
    }>(renderCommandCheatsheet({ json: true }));
    expect(cheatsheet.cheatsheet.sections.find((section) => section.title === "Set Up")).toEqual(expect.objectContaining({
      commands: expect.arrayContaining([
        "/setup plan --answers .omega/setup.answers.json --json",
        "/setup apply --answers .omega/setup.answers.json --yes --json",
        "/setup check --json",
        "/setup verify --json",
        "/setup smoke --json"
      ]),
      setupReference: CHAT_SETUP_COMMAND_REFERENCE
    }));

      const setup = commandPaletteRecords().find((row) => row.name === "/setup");
      expect(setup).toEqual(expect.objectContaining({
        name: "/setup",
        aliases: expect.arrayContaining(["/onboarding", "/onboard"]),
        usage: expect.stringContaining("plan|apply|progress"),
        setupReference: CHAT_SETUP_COMMAND_REFERENCE
      }));
      expect(commandPaletteRecords().find((row) => row.name === "/home")).toEqual(expect.objectContaining({
        name: "/home",
        aliases: expect.arrayContaining(["/dashboard", "/menu"]),
        usage: "/home [--json] | /dashboard [--json] | /menu [--json]",
        acceptsArgs: true,
        category: "core",
        turnEffect: "command-only"
      }));
    expect(commandPaletteRecords().find((row) => row.name === "/connect")).toEqual(expect.objectContaining({
      name: "/connect",
      aliases: expect.arrayContaining(["/connections", "/messaging"]),
      usage: expect.stringContaining("/connect [setup|apps|messaging|notifications] [--json]"),
      acceptsArgs: true,
      turnEffect: "command-only"
    }));
    const connectDetail = renderCommandPalette([], { query: "/connect" });
    expect(connectDetail).toContain("/connect — ");
    expect(connectDetail).toContain("try    /copy-context --json");
    expect(connectDetail).toContain("next   /copy-context --json");
    expect(connectDetail).not.toContain("/messaging slack --json");
    const connectRecord = commandPaletteRecords().find((row) => row.name === "/connect");
    expect(connectRecord).toEqual(expect.objectContaining({
      safeNext: expect.arrayContaining(["/notifications --json", "/copy-context --json"]),
      nextSteps: expect.arrayContaining(["Backend app delivery setup stays hidden from default command discovery."]),
      notes: expect.arrayContaining(["Messaging receipts expose omega-chat-messaging-handoff-path/v0; live delivery remains external-setup-required."])
    }));
    expect(commandPaletteRecords().find((row) => row.name === "/recap")).toEqual(expect.objectContaining({
      name: "/recap",
      aliases: expect.arrayContaining(["/summary"]),
      usage: "/recap [--json] | /summary [--json]",
      acceptsArgs: true,
      category: "session",
      turnEffect: "command-only"
    }));
    const summaryDetail = renderCommandPalette([], { query: "/summary" });
    expect(summaryDetail).toContain("/recap — ");
    expect(summaryDetail).toContain("also   /summary");
    expect(summaryDetail).toContain("usage  /recap [--json] | /summary [--json]");
    expect(summaryDetail).toContain("try    /recap --json");
    expect(summaryDetail).toContain("next   /handoff --json");
    expect(commandPaletteRecords().find((row) => row.name === "/channels")).toEqual(expect.objectContaining({
      name: "/channels",
      aliases: expect.arrayContaining(["/channel", "/messaging-status"]),
      usage: "/channels [--json] | /channel [--json] | /messaging-status [--json]",
      acceptsArgs: true,
      category: "setup",
      turnEffect: "command-only"
    }));
    expect(commandPaletteRecords().find((row) => row.name === "/channels")?.aliases).not.toContain("/remotes");
    expect(commandPaletteRecords().find((row) => row.name === "/notifications")).toEqual(expect.objectContaining({
      name: "/notifications",
      aliases: expect.arrayContaining(["/notify-status", "/presence"]),
      usage: "/notifications [--json] | /notify-status [--json] | /presence [--json]",
      acceptsArgs: true,
      category: "setup",
      turnEffect: "command-only"
    }));
    expect(renderCommandPalette([], { query: "/messaging-status" })).toContain("/channels — ");
    expect(renderCommandPalette([], { query: "/messaging-status" })).toContain("next   /status --json");
    expect(renderCommandPalette([], { query: "/messaging-status" })).toContain("instant — nothing sent to the AI");
    expect(renderCommandPalette([], { query: "/presence" })).toContain("/notifications — ");
    expect(renderCommandPalette([], { query: "/presence" })).toContain("next   /status --json");
    expect(renderCommandPalette([], { query: "/presence" })).toContain("try    /notifications");
    expect(renderCommandPalette([], { query: "/presence" })).toContain("instant — nothing sent to the AI");
    expect(renderCommandPalette([], { query: "/dashboard" })).toContain("/home — ");
    expect(renderCommandPalette([], { query: "/dashboard" })).toContain("next   /setup next --json");
    expect(renderCommandHome([])).toContain("/home");

      for (const [name, usage] of [
        ["/theme", "/theme [auto|plain|color] [--json]"],
        ["/statusline", "/statusline [on|off] [--json]"],
        // OT-FIX-TUI-2: line mode has no vim editing; /keymap and /vim only show the preference there.
        ["/keymap", "/keymap [--json]"],
        ["/vim", "/vim [--json]"],
        ["/verbose", "/verbose [on|off] [--json] | /details [on|off] [--json]"]
      ] as const) {
        expect(commandPaletteRecords().find((row) => row.name === name)).toEqual(expect.objectContaining({
          name,
          usage,
          acceptsArgs: true,
          category: "operator",
          turnEffect: "command-only"
        }));
      }
      const operatorControls = renderCommandPalette([], { category: "operator" });
      expect(operatorControls).toContain("/theme");
        expect(operatorControls).toContain("/statusline");
        expect(operatorControls).toContain("/keymap");
        expect(operatorControls).toContain("/vim");
        expect(operatorControls).toContain("/verbose");
      expect(renderCommandPalette([], { query: "/theme" })).toContain("next   /terminal-setup --json");
      expect(renderCommandPalette([], { query: "/vim" })).toContain("next   /terminal-setup --json");

      const protocolQuery = parseJson<{
      commands: { rows: Array<{ name: string; setupReference?: typeof CHAT_SETUP_COMMAND_REFERENCE }> };
    }>(renderCommandPalette([], { json: true, query: "omega-chat-setup-command-reference/v0" }));
    expect(protocolQuery.commands.rows).toEqual([
      expect.objectContaining({
        name: "/setup",
        setupReference: CHAT_SETUP_COMMAND_REFERENCE
      })
    ]);

    const proofQuery = parseJson<{
      commands: { rows: Array<{ name: string; setupReference?: typeof CHAT_SETUP_COMMAND_REFERENCE }> };
    }>(renderCommandPalette([], { json: true, query: "onboarding proof" }));
    expect(proofQuery.commands.rows).toEqual([
      expect.objectContaining({
        name: "/setup",
        setupReference: CHAT_SETUP_COMMAND_REFERENCE
      })
    ]);

    const detail = renderCommandPalette([], { query: "/onboarding" });
    expect(detail).toContain("/setup — ");
    expect(detail).toContain("also   /onboarding, /onboard");
  });

  it("keeps the local component inspection lane command-only and JSON-discoverable", () => {
    const rowsByName = new Map(commandPaletteRecords().map((row) => [row.name, row]));

    for (const command of FRAMEWORK_INTEGRATION_INSPECTION_PATH) {
      const name = command.split(/\s+/, 1)[0]!;
      const row = rowsByName.get(name);
      expect(row, `${name} is in the command palette`).toBeDefined();
      expect(row?.turnEffect).toBe("command-only");
      expect(row?.acceptsArgs).toBe(true);
      expect(row?.usage).toContain("--json");
    }

    const parsed = parseJson<{
      commands: {
        rows: Array<{ name: string; turnEffect: string; usage: string; acceptsArgs: boolean }>;
      };
    }>(renderCommandPalette([], { json: true, query: "local components" }));
    expect(parsed.commands.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "/components",
        turnEffect: "command-only",
        acceptsArgs: true,
        usage: expect.stringContaining("--json")
      }),
      expect.objectContaining({
        name: "/capabilities",
        turnEffect: "command-only",
        acceptsArgs: true,
        usage: expect.stringContaining("--json")
      })
    ]));
    expect(rowsByName.get("/capabilities")).toEqual(expect.objectContaining({
      aliases: expect.arrayContaining(["/capability"]),
      usage: "/capabilities [--json] | /capability [--json]",
      acceptsArgs: true,
      turnEffect: "command-only"
    }));
    expect(rowsByName.get("/platforms")?.usage).toContain("/compat [query] [--category <category>] [--status <status>] [--include-compat] [--json]");
    expect(rowsByName.get("/platforms")?.usage).toContain("/parity [query] [--category <category>] [--status <status>] [--json]");
    expect(rowsByName.get("/platforms")?.usage).toContain("[--include-compat]");
    expect(rowsByName.get("/platforms")?.usage).toContain("[--parity]");
    expect(rowsByName.get("/platforms")?.usage).toContain("[--coverage native|native-alias|posture|workflow-equivalent]");
  });

  it("keeps backend-heavy continuation commands out of default discovery while preserving /commands --all receipts", () => {
    const hiddenCommands = [
      "/desktop",
      "/teleport",
      "/remote-control",
      "/mobile",
      "/remote"
    ];
    const rowsByName = new Map(commandPaletteRecords().map((row) => [row.name, row]));

    for (const command of hiddenCommands) {
      expect(rowsByName.has(command), `${command} is hidden from /commands`).toBe(false);

      const exact = parseJson<{
        commands: { rows: Array<{ name: string }> };
      }>(renderCommandPalette([], { json: true, query: command }));
      expect(exact.commands.rows).toEqual([]);
    }

    // TUI-B09 (X19): the continuation stubs are retired, so even the full reference (/commands --all) leaves
    // them out; typed, each prints one line (external-platform-surface.ts).
    const full = parseJson<{
      commands: { rows: Array<{ name: string; aliases: string[]; summary: string; turnEffect: string }> };
    }>(renderCommandPalette([], { json: true, showAll: true }));
    const fullNames = full.commands.rows.map((row) => row.name);
    for (const command of hiddenCommands) {
      expect(fullNames, `${command} is retired from /commands --all`).not.toContain(command);
    }

    const channels = rowsByName.get("/channels");
    expect(channels?.aliases).not.toContain("/remotes");
    expect(renderCommandPalette([], { query: "/remotes" })).toContain("no commands matched");

    const mobile = renderUnknownSlashCommand("/mobile now");
    expect(mobile).toContain("Command not run: /mobile needs external integration setup");
    expect(mobile).toContain("Local alternatives:");
    expect(mobile).toContain("/copy-context --json");
    expect(mobile).toContain("Inspect: /platforms mobile --json");

    const desktopAlias = renderUnknownSlashCommand("/app");
    expect(desktopAlias).toContain("Command not run: /app needs external integration setup");
    expect(desktopAlias).toContain("Inspect: /platforms desktop --json");

    const teleportAlias = renderUnknownSlashCommand("/tp");
    expect(teleportAlias).toContain("Command not run: /tp needs hosted backend support");
    expect(teleportAlias).toContain("Inspect: /platforms teleport --json");

    const mobileAlias = renderUnknownSlashCommand("/ios");
    expect(mobileAlias).toContain("Command not run: /ios needs external integration setup");
    expect(mobileAlias).toContain("Inspect: /platforms mobile --json");

    const androidAlias = renderUnknownSlashCommand("/android");
    expect(androidAlias).toContain("Command not run: /android needs external integration setup");
    expect(androidAlias).toContain("Inspect: /platforms mobile --json");

    const remoteAlias = renderUnknownSlashCommand("/remotes");
    expect(remoteAlias).toContain("Command not run: /remotes needs hosted backend support");
    expect(remoteAlias).toContain("Inspect: /platforms remote --json");

    const remoteControl = renderUnknownSlashCommand("/remote-control --json", [], { json: true });
    expect(parseJson<{
      commandError: {
        token: string;
        reason: string;
        availability: { discoverableInCommands: boolean; registered: boolean };
        alternatives: Array<{ command: string }>;
      };
    }>(remoteControl).commandError).toEqual(expect.objectContaining({
      token: "/remote-control",
      reason: "hosted-backend-unavailable",
      availability: expect.objectContaining({
        discoverableInCommands: false,
        registered: false
      }),
      alternatives: expect.arrayContaining([{ command: "/activity --json" }])
    }));

    const remoteControlAlias = renderUnknownSlashCommand("/rc --json", [], { json: true });
    expect(parseJson<{
      commandError: {
        token: string;
        reason: string;
        availability: { discoverableInCommands: boolean; registered: boolean };
        next: { inspect: string; commandsJson: string };
      };
    }>(remoteControlAlias).commandError).toEqual(expect.objectContaining({
      token: "/rc",
      reason: "hosted-backend-unavailable",
      availability: expect.objectContaining({
        discoverableInCommands: false,
        registered: false
      }),
      next: {
        inspect: "/platforms remote-control --json",
        commandsJson: "/commands --json"
      }
    }));
  });

  it("makes local component routes discoverable in usage, quickstart, and search", () => {
    const rowsByName = new Map(commandPaletteRecords().map((row) => [row.name, row]));

    expect(rowsByName.get("/permissions")).toEqual(expect.objectContaining({
      summary: expect.stringContaining("what Omega may do without asking"),
      usage: "/permissions [queue|grants|rules] [--json] | /permissions revoke <id> [--json]",
      acceptsArgs: true,
      turnEffect: "command-only"
    }));
    expect(rowsByName.get("/memory")).toEqual(expect.objectContaining({
      summary: expect.stringContaining("what Omega remembers in this project"),
      usage: "/memory [search <query>|ops <id>|conflicts|conflict policy] [--json] | /memories [search <query>|ops <id>|conflicts|conflict policy] [--json]",
      aliases: expect.arrayContaining(["/memories"]),
      acceptsArgs: true,
      turnEffect: "command-only"
    }));
    expect(rowsByName.get("/memory")?.usage).toContain("conflict policy");
    expect(rowsByName.get("/realtime")).toEqual(expect.objectContaining({
      summary: expect.stringContaining("live session events"),
      usage: expect.stringContaining("list|get|events|replay|stats|close"),
      acceptsArgs: true,
      turnEffect: "command-only"
    }));
    expect(rowsByName.get("/society")).toEqual(expect.objectContaining({
      summary: expect.stringContaining("form does not launch"),
      usage: "/society [form --goal <text> [--roster <path> [--roles <path>]]|optimize [--fitness <path> [--current <path>]]|schedule-plan] [--json]",
      acceptsArgs: true,
      turnEffect: "command-only"
    }));
    expect(rowsByName.get("/pr-comments")).toEqual(expect.objectContaining({
      summary: expect.stringContaining("PR review-comment inspection"),
      usage: "/pr-comments [pr]",
      acceptsArgs: true,
      turnEffect: "command-only"
    }));
    expect(rowsByName.get("/tools")?.usage).toContain("--read-only|--readonly|--writes|--acts");
    expect(rowsByName.get("/resources")?.usage).toContain("/resources read|cat <uri>");
    expect(rowsByName.get("/prompts")?.usage).toContain("/prompts get|show <name>");
    expect(rowsByName.get("/mcp")?.usage).toContain("reconnect <name>|enable [name|all]|disable [name|all]");
    expect(rowsByName.get("/prompts")?.usage).toContain("/prompts registry [list|get <name>] [--json]");

    const human = renderCommandCheatsheet();
    expect(human).toContain("PM order: 1. First-run setup  ->  2. Live status  ->  3. Component audit  ->  4. Manual handoff  ->  5. Release readiness  ->  6. Actions");
    expect(human).toContain("Owner commands: /instructions --json  ->  /components --json  ->  /activity --json  ->  /commands --json  ->  /release checklist --json");
    expect(human).toContain("Local Components: inspect shipped local components, tools, MCP receipts, prompts, and permissions without a model turn");
    expect(human).toContain(FRAMEWORK_INTEGRATION_INSPECTION_PATH.join("  ->  "));
    expect(human).not.toContain("Bridge Receipts:");

    const cheatsheet = parseJson<{
      cheatsheet: {
        priority: {
          protocol: string;
          sourceCommand: string;
          policy: string;
          next: string[];
          stages: Array<{ order: number; id: string; ownerCommand: string }>;
          safety: Record<string, boolean>;
        };
      };
    }>(renderCommandCheatsheet({ json: true })).cheatsheet;
    expect(cheatsheet.priority).toEqual(expect.objectContaining({
      protocol: "omega-chat-release-priority/v0",
      sourceCommand: "/quickstart --json",
      policy: "pm-ordered-release-slices",
      next: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"],
      stages: [
        expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
        expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
        expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
        expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
        expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
      ],
      safety: expect.objectContaining({
        commandOnly: true,
        localChatLayerOnly: true,
        runsCommands: false,
        liveNetwork: false,
        modelTurn: false
      })
    }));

    const localComponentsSection = parseJson<{
      cheatsheet: {
        sections: Array<{ title: string; intent: string; commands: string[] }>;
      };
    }>(renderCommandCheatsheet({ json: true })).cheatsheet.sections.find((section) => section.title === "Local Components");
    expect(localComponentsSection).toEqual({
      title: "Local Components",
      intent: "inspect shipped local components, tools, MCP receipts, prompts, and permissions without a model turn",
      commands: FRAMEWORK_INTEGRATION_INSPECTION_PATH
    });

    function matchingPayload(query: string): { query?: string; rows: Array<{ name: string }> } {
      return parseJson<{
        commands: { query?: string; rows: Array<{ name: string }> };
      }>(renderCommandPalette([], { json: true, query })).commands;
    }

    function matchingNames(query: string): string[] {
      return matchingPayload(query).rows.map((row) => row.name);
    }

    expect(matchingNames("local components")).toEqual(expect.arrayContaining([
      "/components",
      "/capabilities",
      "/tools",
      "/mcp",
      "/prompts",
      "/permissions"
    ]));
    const quotedComponents = matchingPayload('"Local Components"');
    expect(quotedComponents.query).toBe("local components");
    expect(quotedComponents.rows.map((row) => row.name)).toEqual(expect.arrayContaining([
      "/components",
      "/capabilities",
      "/tools",
      "/mcp",
      "/prompts",
      "/permissions"
    ]));
    expect(matchingNames("'memory conflict policy'")).toContain("/memory");
    expect(matchingNames("mcp list")).toContain("/mcp");
    expect(matchingNames("prompts registry")).toContain("/prompts");
    expect(matchingNames("sandbox, approvals")).toContain("/permissions");
    expect(matchingNames("remembers in this project")).toContain("/memory");
    expect(matchingNames("pr-comments")).toContain("/pr-comments");
  });

  it("makes release-phase and component-version queries find the inspection path", () => {
    const release = parseJson<{
      commands: { count: number; rows: Array<{ name: string }>; quickstart: { firstReleasableChatPhase: { visibleCommands: string[] } } };
    }>(renderCommandPalette([], { json: true, query: "first releasable" }));
    const releaseNames = release.commands.rows.map((row) => row.name);

    expect(release.commands.count).toBe(7);
    expect(releaseNames).toEqual(expect.arrayContaining([
      "/release",
      "/dogfood",
      "/components",
      "/framework",
      "/readiness",
      "/progress",
      "/blockers"
    ]));
    expect(release.commands.quickstart.firstReleasableChatPhase.visibleCommands).toEqual(FIRST_RELEASABLE_INSPECTION_PATH);

    const phaseInspection = parseJson<{
      commands: { rows: Array<{ name: string }> };
    }>(renderCommandPalette([], { json: true, query: "phase inspection" }));
    expect(phaseInspection.commands.rows.map((row) => row.name)).toEqual(expect.arrayContaining([
      "/release",
      "/components",
      "/framework",
      "/readiness",
      "/progress",
      "/blockers"
    ]));

    const componentVersion = parseJson<{
      commands: { rows: Array<{ name: string; summary: string }> };
    }>(renderCommandPalette([], { json: true, query: "component wiring" }));
    expect(componentVersion.commands.rows).toEqual([
      expect.objectContaining({
        name: "/components",
        summary: expect.stringContaining("component wiring")
      })
    ]);

    expect(commandPaletteRecords().find((row) => row.name === "/framework")?.summary).toContain("framework internals");

    const proofContract = parseJson<{
      commands: { rows: Array<{ name: string; quickstart?: { releaseProof?: typeof RELEASE_PROOF_METADATA } }> };
    }>(renderCommandPalette([], { json: true, query: "omega-chat-m1-release-verification/v0" }));
    expect(proofContract.commands.rows).toEqual([
      expect.objectContaining({
        name: "/release",
        quickstart: expect.objectContaining({
          releaseProof: RELEASE_PROOF_METADATA
        })
      })
    ]);

    const packageSequence = parseJson<{
      commands: { rows: Array<{ name: string; quickstart?: { releaseProof?: typeof RELEASE_PROOF_METADATA } }> };
    }>(renderCommandPalette([], { json: true, query: "omega-chat-m1-release-package-sequence/v0" }));
    expect(packageSequence.commands.rows).toEqual([
      expect.objectContaining({
        name: "/release",
        quickstart: expect.objectContaining({
          releaseProof: RELEASE_PROOF_METADATA
        })
      })
    ]);
  });

  it("makes release status/proof shortcuts discoverable as first-release palette aliases", () => {
    const rows = commandPaletteRecords();
    const release = rows.find((row) => row.name === "/release");
    expect(release).toEqual(expect.objectContaining({
      name: "/release",
      aliases: expect.arrayContaining(["/ship", "/m1-release", "/release-status"]),
      summary: expect.stringContaining("ship checklist and release status"),
      quickstart: expect.objectContaining({
        phase: "M-1",
        label: "First releasable chat-layer phase inspection path",
        role: "release status, feature matrix, deployment readiness, checklist, run, persisted evidence, package verdict, package proof, package evidence, and notes proof contract",
        releaseProof: RELEASE_PROOF_METADATA
      })
    }));

    // Each release-status shortcut resolves to the compact /release card; the full
    // quickstart/release proof metadata stays in the --json record asserted below.
    for (const shortcut of RELEASE_STATUS_SHORTCUTS) {
      const detail = renderCommandPalette([], { query: shortcut });
      expect(detail).toContain("/release — ship checklist and release status, with verification evidence (maintainers)");
      expect(detail).toContain("also   /ship, /m1-release, /release-status");
      expect(detail).toContain("instant — nothing sent to the AI");
    }

    const shipQuery = parseJson<{
      commands: {
        rows: Array<{ name: string; aliases: string[]; quickstart?: { phase: string; label: string; role: string; releaseProof?: typeof RELEASE_PROOF_METADATA } }>;
      };
    }>(renderCommandPalette([], { json: true, query: "ship" }));
    expect(shipQuery.commands.rows).toEqual([
      expect.objectContaining({
        name: "/release",
        aliases: expect.arrayContaining(["/ship", "/m1-release", "/release-status"]),
        quickstart: expect.objectContaining({
          phase: "M-1",
          label: "First releasable chat-layer phase inspection path",
          role: "release status, feature matrix, deployment readiness, checklist, run, persisted evidence, package verdict, package proof, package evidence, and notes proof contract",
          releaseProof: RELEASE_PROOF_METADATA
        })
      })
    ]);
  });

  it("keeps internal vocabulary out of every user-visible core/standard command summary", () => {
    // The house copy rules for user-facing display strings: internal mechanism words never reach a
    // summary a normal user can see. Command NAMES are stable API and exempt (e.g. /society-mode), so
    // slash tokens are stripped before matching. Operator/release ("advanced") commands only surface in
    // /help all or when typed, and stay out of this gate.
    const banned = /\b(society|societies|organisms?|lanes?|receipts?|postures?|cockpit|task-tree|elastic|preflight|M-1|settlement)\b/i;
    const stripCommandTokens = (text: string): string => text.replace(/\/[a-z0-9_?-]+/gi, " ");
    for (const record of commandPaletteRecords()) {
      const visibility = slashDiscoveryVisibility({
        name: record.name,
        summary: record.summary,
        aliases: record.aliases,
        category: record.category
      });
      if (visibility === "advanced") {
        continue;
      }
      expect(stripCommandTokens(record.summary), `${record.name} summary: ${record.summary}`).not.toMatch(banned);
    }
    for (const command of TUI_NATIVE_COMMANDS) {
      expect(stripCommandTokens(command.summary), `${command.name} summary: ${command.summary}`).not.toMatch(banned);
    }
  });

  it("renders grammatical headers for effect-filtered lists (never '… to the ai commands:')", () => {
    // The effect LABELS are sentence fragments; lowercasing them into "<label> commands:" produced
    // "… instant — nothing sent to the ai commands:". Headers now use noun-phrase headings.
    const commandOnly = renderCommandPalette([], { turnEffect: "command-only" });
    expect(commandOnly).toContain("instant commands (nothing sent to the AI):");
    expect(commandOnly.toLowerCase()).not.toContain("to the ai commands:");

    const modelTurn = renderCommandPalette([], { turnEffect: "model-turn" });
    expect(modelTurn).toContain("asks-the-AI commands:");

    const combined = renderCommandPalette([], { category: "core", turnEffect: "command-only" });
    expect(combined).toContain("Core — instant commands (nothing sent to the AI):");

    // Category-only headers keep their original shape.
    const categoryOnly = renderCommandPalette([], { category: "core" });
    expect(categoryOnly).toContain("Core commands:");
  });
});

describe("/help + /commands theming — single visual language (Phase 7 scale-out)", () => {
  const ESC = String.fromCharCode(27);
  const stripAnsi = (text: string): string => text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");

  it("the /help cheatsheet colors without ANSI width shear and keeps --json clean", () => {
    const plain = renderCommandCheatsheet({ color: false });
    const colored = renderCommandCheatsheet({ color: true });
    expect(colored).not.toBe(plain); // the bold header + muted labels carry color
    expect(stripAnsi(colored)).toBe(plain); // ...but the visible text is identical (no shear)
    const j = renderCommandCheatsheet({ json: true, color: true });
    expect(j).toBe(renderCommandCheatsheet({ json: true, color: false }));
    expect(stripAnsi(j)).toBe(j); // json carries no ANSI
  });

  it("the /commands palette body colors without ANSI width shear and keeps --json clean", () => {
    const plain = renderCommandPalette([], { showAll: true, color: false });
    const colored = renderCommandPalette([], { showAll: true, color: true });
    expect(colored).not.toBe(plain); // the bold title + muted category labels + release block carry color
    expect(stripAnsi(colored)).toBe(plain); // ...but the visible columns are identical
    const j = renderCommandPalette([], { showAll: true, json: true, color: true });
    expect(j).toBe(renderCommandPalette([], { showAll: true, json: true, color: false }));
  });
});

describe("scheduler discoverability (OMEGA-QA-012)", () => {
  function rowsFor(query: string): readonly string[] {
    const parsed = JSON.parse(renderCommandPalette(commandPaletteRecords(), { json: true, query })) as {
      commands: { readonly rows?: readonly { readonly name: string }[] };
    };
    return (parsed.commands.rows ?? []).map((row) => row.name);
  }

  it("finds the durable-task scheduler by schedule, remind and reminder", () => {
    // `/schedule` is routed to the local scheduler by tui/slash.ts, but was absent from the palette
    // AND listed as discovery-hidden, so `/help schedule` surfaced release prose and nothing else.
    expect(rowsFor("schedule")).toEqual(["/schedule"]);
    expect(rowsFor("remind")).toEqual(["/schedule"]);
    expect(rowsFor("reminder")).toEqual(["/schedule"]);
  });

  it("ranks the exact command above prose that merely mentions the word", () => {
    const later = rowsFor("later");
    expect(later).toContain("/schedule");
    // An exact name hit collapses to that one command rather than a wall of loosely matching text.
    expect(rowsFor("schedule").length).toBe(1);
    expect(later.length).toBeGreaterThan(1);
  });

  it("describes what the scheduler actually accepts", () => {
    const record = commandPaletteRecords().find((entry) => entry.name === "/schedule");
    expect(record?.summary).toContain("in 5m");
    expect(record?.summary).toContain("every 1h");
    expect(record?.summary).toContain("cancel");
  });
});

describe("answer-display docs: /raw summary", () => {
  it("describes formatting without promising earlier answer display", () => {
    const raw = commandPaletteRecords([], { includeHidden: true }).find((entry) => entry.name === "/raw");
    expect(raw?.summary).toBe("toggle raw text formatting (not answer-check timing) — /raw [on|off]");
  });
});

describe("/model reads the same on every help surface (h07-04)", () => {
  it("line-mode /help all and the TUI catalog both say what /model does and name /backend", () => {
    const lineMode = commandPaletteRecords().find((record) => record.name === "/model");
    const tui = TUI_NATIVE_COMMANDS.find((command) => command.name === "/model");
    for (const text of [lineMode?.summary, tui?.summary]) {
      expect(text).toContain("choose which AI model to use");
      expect(text).toContain("(also /backend)");
    }
  });
});

describe("/clear and image/vision help honesty", () => {
  it("documents /clear per surface (line-mode resets chat; TUI clears view)", () => {
    const lineClear = commandPaletteRecords([], { includeHidden: true }).find((entry) => entry.name === "/clear");
    expect(lineClear?.summary).toBe("clear chat context; use /cls or /clear screen for screen-only clearing");

    const lineHelp = renderCommandPalette([], { query: "/clear" });
    expect(lineHelp).toContain("clear chat context");
    expect(lineHelp).toContain("/clear screen");

    const tuiClear = TUI_NATIVE_COMMANDS.find((entry) => entry.name === "/clear");
    expect(tuiClear).toBeDefined();
    const tuiHelp = renderCommandPalette([], {
      query: "/clear",
      surfaceCommands:
        tuiClear === undefined
          ? []
          : [
              {
                name: tuiClear.name,
                summary: tuiClear.summary,
                ...(tuiClear.aliases !== undefined ? { aliases: tuiClear.aliases } : {}),
                acceptsArgs: true
              }
            ]
    });
    expect(tuiHelp).toContain("clear the view; the conversation continues — /clear context starts a fresh one");
  });

  it("surfaces @<path>, Ctrl+V, and vision-model guidance for /help image and /help vision without listing retired /image", () => {
    expect(commandPaletteRecords([], { includeHidden: true }).some((e) => e.name === "/image")).toBe(false);

    const imageHelp = renderCommandPalette([], { query: "image" });
    expect(imageHelp).toContain("/mention");
    expect(imageHelp).toContain("/paste");

    const mentionDetail = renderCommandPalette([], { query: "/mention" });
    expect(mentionDetail).toContain("@<path>");
    expect(mentionDetail).toContain("Ctrl+V");

    const visionHelp = renderCommandPalette([], { query: "vision" });
    expect(visionHelp).toContain("/model");
    expect(visionHelp).toContain("/mention");
  });
});
