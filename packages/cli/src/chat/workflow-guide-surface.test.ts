import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
  CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS
} from "./m1-acceptance-verification.js";
import { CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS } from "./command-center.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE } from "./setup-wizard.js";
import { createWorkflowGuideSlashCommand, createWorkflowsSlashCommand } from "./workflow-guide-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const SETUP_PROOF_EVIDENCE_COMMANDS = [
  "/setup status --json",
  "/setup next --json",
  "/onboarding --json",
  "/onboard --json",
  "/setup progress --json",
  "/setup questions --json",
  "/setup plan --json",
  "/setup bootstrap --json",
  "/setup plan --answers .omega/setup.answers.json --json",
  "/setup apply --answers .omega/setup.answers.json --yes --json",
  "/setup check --json",
  "/setup verify --json",
  "/setup smoke --json",
  "/setup wizard",
  "/setup plan --answers <answers.json> --json",
  "/setup apply --answers <answers.json> --yes --json"
] as const;

const SETUP_PROOF_EXPECTED_EVIDENCE = [
  "omega-chat-setup-status/v0 reports setup readiness and exact next setup commands",
  "omega-chat-setup-next/v0 exposes canonical setup triage and onboarding aliases",
  "omega-chat-setup-progress/v0 reports required setup gates and exact next commands",
  "omega-chat-setup-questions/v0 exposes the no-secret answer schema/template",
  "omega-chat-setup-plan/v0 previews non-secret config without writing",
  "omega-chat-setup-bootstrap/v0 names the answer-file template and commands",
  "interactive /setup wizard is visible as the non-JSON remediation path",
  "omega-chat-setup-bootstrap/v0 answer-file receipt plus redacted/no-secret dry-run preview",
  "omega-chat-setup-apply/v0 apply receipt with explicit --yes confirmation",
  "setup verification reports project chat config can be parsed"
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

describe("workflow guide surface", () => {
  it("emits a context-to-diff workflow guide with command-only safety metadata", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowGuideSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/workflow context-diff --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      workflowGuide: {
        protocol: string;
        id: string;
        modelTurn: boolean;
        safety: { writes: boolean; liveNetwork: boolean; modelTurn: boolean };
        steps: Array<{ id: string; commands: string[]; evidence: string[] }>;
        reviewLoop: {
          protocol: string;
          sourceReceipt: string;
          inspectCommand: string;
          writeGate: string;
          recoverCommands: string[];
          verifyCommands: string[];
          handoffCommands: string[];
          safety: { guideOnly: boolean; runsCommands: boolean; writes: boolean; modelTurn: boolean };
        };
        acceptance: string[];
      };
    };
    expect(parsed.workflowGuide.protocol).toBe("omega-chat-workflow-guide/v0");
    expect(parsed.workflowGuide.id).toBe("context-to-diff");
    expect(parsed.workflowGuide.modelTurn).toBe(false);
    expect(parsed.workflowGuide.safety).toMatchObject({
      writes: false,
      liveNetwork: false,
      modelTurn: false
    });
    expect(parsed.workflowGuide.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "inspect", commands: expect.arrayContaining(["/context --json", "/map --json"]) }),
      expect.objectContaining({ id: "do-work", commands: expect.arrayContaining(["/run <command>", "/test [command]", "/lint [command]"]) }),
      expect.objectContaining({ id: "review-recover", commands: expect.arrayContaining(["/diff --json", "/undo --json", "/redo --json"]) }),
      expect.objectContaining({ id: "handoff", commands: expect.arrayContaining(["/handoff --json"]) })
    ]));
    expect(parsed.workflowGuide.reviewLoop).toEqual({
      protocol: "omega-chat-workflow-diff-review-loop/v0",
      sourceReceipt: "omega-chat-diff-review/v0",
      inspectCommand: "/diff --json",
      writeGate: "file writes are apply/reject reviewed before landing",
      recoverCommands: ["/undo --json", "/redo --json"],
      verifyCommands: ["/test [command]", "/release checklist --json"],
      handoffCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
      safety: {
        guideOnly: true,
        runsCommands: false,
        writes: false,
        modelTurn: false
      }
    });
    expect(parsed.workflowGuide.acceptance.join(" ")).toContain("without leaving chat");
    expect(parsed.workflowGuide.acceptance.join(" ")).toContain("omega-chat-diff-review/v0");
  });

  const firstTaskIn = async (files: readonly string[], folders: readonly string[] = []): Promise<string> => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-first-task-guide-"));
    onTestFinished(() => rmSync(workspaceRoot, { recursive: true, force: true }));
    for (const folder of folders) mkdirSync(path.join(workspaceRoot, folder));
    for (const file of files) writeFileSync(path.join(workspaceRoot, file), "fixture\n");
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowGuideSlashCommand({ io: { stdout: out.stdout }, json: false, workspaceRoot }));
    await expect(registry.dispatch("/first-task", undefined)).resolves.toBe(true);
    return out.text();
  };

  it("/first-task in a folder of documents offers starter tasks for its files", async () => {
    const text = await firstTaskIn(["brief.pdf", "budget.xlsx", "actuals.csv", "notes.md"]);
    expect(text).toContain("workflow: first-task");
    expect(text).toContain("starter tasks:");
    expect(text).toContain("1 PDF → compare them in one table — shows the plan first");
    expect(text).toContain("2 spreadsheets → merge + summary sheet — shows the plan first");
    expect(text).toContain("1 note → turn them into a weekly report — shows the plan first");
  });

  it.each([
    ["a git repo of code", ["package.json", "index.ts", "README.md"], [".git", "src"]],
    ["a git repo of documents", ["README.md", "guide.md"], [".git"]],
    ["a code folder without git", ["main.py", "util.py", "README.md"], []],
    ["an empty folder", [], []]
  ])("/first-task in %s shows the coding guide", async (_name, files, folders) => {
    const text = await firstTaskIn(files, folders);
    expect(text).toContain("workflow: context-to-diff");
    expect(text).toContain("First coding task");
    expect(text).toContain("write gate     file writes are apply/reject reviewed before landing");
    expect(text).not.toContain("starter tasks:");
    expect(text).not.toContain("spreadsheet");
  });

  it("supports list and alias forms in human and JSON modes", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowGuideSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/recipe list --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/first-task", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/acceptance --json", undefined)).resolves.toBe(true);

    const lines = out.text().split("\n");
    const listLine = lines.find((line) => line.startsWith("{\"workflowGuides\":"));
    expect(listLine).toBeDefined();
    expect(JSON.parse(listLine!) as unknown).toEqual({
      workflowGuides: expect.objectContaining({
        protocol: "omega-chat-workflow-guide-list/v0",
        modelTurn: false,
        workflows: expect.arrayContaining([
          expect.objectContaining({ id: "context-to-diff", command: "/workflow context-diff --json" }),
          expect.objectContaining({ id: "m1-acceptance", command: "/workflow m1 --json" })
        ])
      })
    });
    expect(out.text()).toContain("workflow: context-to-diff");
    expect(out.text()).toContain("review loop    /diff --json -> omega-chat-diff-review/v0");
    expect(out.text()).toContain("write gate     file writes are apply/reject reviewed before landing");
    expect(out.text()).toContain("recover        /undo --json -> /redo --json");
    const acceptanceLine = lines.find((line) => line.startsWith("{\"workflowGuide\":") && line.includes("\"id\":\"m1-acceptance\""));
    expect(acceptanceLine, "an /acceptance JSON guide was emitted").toBeDefined();
    const acceptance = JSON.parse(acceptanceLine!) as {
      workflowGuide: {
        protocol: string;
        id: string;
        modelTurn: boolean;
        steps: Array<{
          id: string;
          commands: string[];
          evidence: string[];
          verification?: { evidenceCommands: string[]; expectedEvidence: string[]; passCriteria: string[] };
        }>;
        placeholders: Array<{ token: string; sourceCommands: string[]; example: string }>;
        releasePackageSequence: Record<string, unknown>;
        acceptance: string[];
      };
    };
    expect(acceptance.workflowGuide.protocol).toBe("omega-chat-workflow-guide/v0");
    expect(acceptance.workflowGuide.id).toBe("m1-acceptance");
    expect(acceptance.workflowGuide.modelTurn).toBe(false);
    expect(acceptance.workflowGuide.releasePackageSequence).toEqual(CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE);
    expect(acceptance.workflowGuide.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "bootstrap",
        commands: expect.arrayContaining([
          "/setup bootstrap --json",
          "/setup plan --answers <answers.json> --json",
          "/setup apply --answers <answers.json> --yes --json",
          "/setup check --json",
          "/setup verify --json"
        ]),
        verification: expect.objectContaining({
          evidenceCommands: expect.arrayContaining([...SETUP_PROOF_EVIDENCE_COMMANDS]),
          expectedEvidence: expect.arrayContaining([...SETUP_PROOF_EXPECTED_EVIDENCE]),
          passCriteria: expect.arrayContaining(["dry-run succeeds before apply"])
        })
      }),
      expect.objectContaining({
        id: "orient",
        commands: expect.arrayContaining(["/models --json", "/readiness --json"]),
        verification: expect.objectContaining({
          evidenceCommands: ["/help --cheatsheet", "/models --json", "/readiness --json"],
          passCriteria: expect.arrayContaining(["operator can discover setup, model, readiness, and acceptance commands from chat"])
        })
      }),
      expect.objectContaining({
        id: "inspect-organs",
        commands: expect.arrayContaining([
          "/setup next --json",
          "/models --json",
          "/capabilities --json",
          "/tools --json",
          ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS
        ]),
        evidence: expect.arrayContaining(["tool/MCP no-live-probe receipts", "integration hooks/IDE posture"]),
        verification: expect.objectContaining({
          evidenceCommands: expect.arrayContaining([...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS]),
          expectedEvidence: expect.arrayContaining([
            "tool/MCP/platform inspection receipts for /platforms, /platforms --parity, /mcp, /mcp list, /resources, /prompts, /prompts registry, /apps, /plugins, /skills, /hooks, and /ide default to command-only/no-live-probe evidence"
          ]),
          passCriteria: expect.arrayContaining([
            "default tool/MCP/platform inspection does not live-probe; MCP resource/prompt reads require explicit --live or --probe"
          ])
        })
      }),
      expect.objectContaining({
        id: "team-lane",
        commands: expect.arrayContaining([
          "/agents --json",
          "/society --json",
          ...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
          "/background researcher <task>",
          "/cancel-task <id> --json",
          "/merge-task <id>"
        ]),
        evidence: expect.arrayContaining(["parallel team plan"]),
        verification: expect.objectContaining({
          evidenceCommands: expect.arrayContaining([
            "/agents --json",
            "/society --json",
            ...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
            "/tasks --json"
          ]),
          passCriteria: expect.arrayContaining(["delegation starts only after roster/society inspection"])
        })
      }),
      expect.objectContaining({
        id: "handoff",
        commands: expect.arrayContaining(["/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS]),
        evidence: expect.arrayContaining(["persisted release-run artifact", "release-run artifact inspection", "release package verdict", "final package proof", "persisted package-proof inspection", "release.handoffPackage first-release package commands"]),
        verification: expect.objectContaining({
          evidenceCommands: ["/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS],
          expectedEvidence: expect.arrayContaining([
            "omega-chat-m1-release/v0 embeds omega-chat-m1-release-verification/v0 proof block",
            "omega-chat-m1-release-run/v0 persists an omega-chat-m1-release-run-artifact/v0 workspace artifact",
            "omega-chat-m1-release-run-artifact-inspection/v0 inspects persisted release-run artifacts without raw child output",
            "omega-chat-m1-release-package/v0 reports release package status over release gates, persisted evidence, candidate status, and handoff package commands",
            "omega-chat-m1-release-package-proof/v0 executes the final package proof after the read-only package verdict",
            "omega-chat-m1-release-package-proof-artifact-inspection/v0 inspects persisted package-proof evidence without rerunning package commands",
            `omega-chat-m1-release-handoff-package/v0 at release.handoffPackage lists first-release packageCommands: ${CHAT_MANUAL_HANDOFF_COMMANDS.join(", ")}`,
            "omega-chat-handoff/v0 includes resume command and M-1 acceptance guide metadata"
          ]),
          passCriteria: expect.arrayContaining([
            "release verification proof block carries evidence, expected evidence, pass criteria, command queue, and receipt-only safety",
            "release run persists a deterministic artifact and release evidence inspects it without rerunning commands",
            "release package verdict is available after persisted run evidence and before final handoff packaging",
            `release.handoffPackage names ${CHAT_MANUAL_HANDOFF_COMMANDS.slice(0, -1).join(", ")}, and ${CHAT_MANUAL_HANDOFF_COMMANDS[CHAT_MANUAL_HANDOFF_COMMANDS.length - 1]} as first-release acceptance proof commands`
          ])
        })
      })
    ]));
    const bootstrapStep = acceptance.workflowGuide.steps.find((step) => step.id === "bootstrap");
    expect(bootstrapStep).toBeDefined();
    expect(bootstrapStep!.commands.indexOf("/setup apply --answers <answers.json> --yes --json")).toBeLessThan(
      bootstrapStep!.commands.lastIndexOf("/setup check --json")
    );
    expect(bootstrapStep!.commands.lastIndexOf("/setup check --json")).toBeLessThan(
      bootstrapStep!.commands.lastIndexOf("/setup verify --json")
    );
    expect(acceptance.workflowGuide.placeholders).toEqual(expect.arrayContaining([
      expect.objectContaining({ token: "<answers.json>", sourceCommands: expect.arrayContaining(["/setup bootstrap --json", "/setup questions --json"]) }),
      expect.objectContaining({ token: "<file>", sourceCommands: expect.arrayContaining(["/map --json"]) }),
      expect.objectContaining({ token: "<task>", sourceCommands: expect.arrayContaining(["/acceptance --json"]) }),
      expect.objectContaining({ token: "<id>", sourceCommands: expect.arrayContaining(["/tasks --json"]) })
    ]));
    expect(acceptance.workflowGuide.acceptance.join(" ")).toContain("fresh engineer");
    expect(acceptance.workflowGuide.acceptance.join(" ")).toContain("Release package proof is inspected");
    expect(acceptance.workflowGuide.acceptance.join(" ")).toContain(`release.handoffPackage packageCommands: ${CHAT_MANUAL_HANDOFF_COMMANDS.join(", ")}`);
    expect(out.text()).toContain("no writes | no server start | no secret reads | no live network | no model turn");
    expect(out.text()).not.toContain("omega setup --answers <answers.json> --apply --check --smoke --yes --json");

    await expect(registry.dispatch("/workflow m1", undefined)).resolves.toBe(true);
    expect(out.text()).toContain("placeholders:");
    expect(out.text()).toContain("<answers.json>");
    expect(out.text()).toContain("verify");
    expect(out.text()).toContain("pass");
    expect(out.text()).toContain("release seq    /release package --json -> releasePackage.finalSequence (omega-chat-m1-release-package-sequence/v0)");
    expect(out.text()).toContain(["/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS].join(" -> "));
    expect(out.text()).not.toContain("omega setup --answers <answers.json> --apply --check --smoke --yes --json");
  });

  it("preserves the full /workflows JSON receipt", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/workflows --json", undefined)).resolves.toBe(true);

    const workflowsLine = out.text().split("\n").find((line) => line.startsWith("{\"workflows\":"));
    expect(workflowsLine).toBeDefined();
    const parsed = JSON.parse(workflowsLine!) as {
      workflows: {
        protocol: string;
        command: string;
        sourceCommands: string[];
        status: string;
        modelTurn: boolean;
        guides: Array<{ id: string; title: string; command: string; stepCount: number; next: string }>;
        reviewLoop: {
          protocol: string;
          sourceReceipt: string;
          inspectCommand: string;
          writeGate: string;
          recoverCommands: string[];
          verifyCommands: string[];
          handoffCommands: string[];
          safety: { guideOnly: boolean; runsCommands: boolean; writes: boolean; modelTurn: boolean };
        };
        categories: Array<{ id: string; title: string; commands: string[]; next: string[]; safety: string[] }>;
        next: string[];
        safety: {
          receiptOnly: boolean;
          runsCommands: boolean;
          writes: boolean;
          startsServer: boolean;
          readsSecrets: boolean;
          liveNetwork: boolean;
          modelTurn: boolean;
        };
      };
    };
    expect(parsed.workflows).toMatchObject({
      protocol: "omega-chat-workflows/v0",
      command: "/workflows --json",
      sourceCommands: [
        "/workflow list --json",
        "/workflow context-diff --json",
        "/workflow m1 --json",
        "/todos --json",
        "/tasks --json",
        "/readiness --json"
      ],
      status: "ready",
      modelTurn: false,
      guides: [
        expect.objectContaining({ id: "context-to-diff", command: "/workflow context-diff --json", stepCount: 5 }),
        expect.objectContaining({ id: "m1-acceptance", command: "/workflow m1 --json", stepCount: 6 })
      ],
      reviewLoop: {
        protocol: "omega-chat-workflow-diff-review-loop/v0",
        sourceReceipt: "omega-chat-diff-review/v0",
        inspectCommand: "/diff --json",
        writeGate: "file writes are apply/reject reviewed before landing",
        recoverCommands: ["/undo --json", "/redo --json"],
        verifyCommands: ["/test [command]", "/release checklist --json"],
        handoffCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
        safety: {
          guideOnly: true,
          runsCommands: false,
          writes: false,
          modelTurn: false
        }
      },
      categories: expect.arrayContaining([
        expect.objectContaining({
          id: "first-run-setup",
          commands: ["/home", "/instructions --json", "/onboarding --json", "/setup next --json", "/setup questions --json", "/setup bootstrap --write --yes --json", "/setup plan --answers .omega/setup.answers.json --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup check --json", "/setup verify --json", "/terminal-setup --json", "/setup wizard"]
        }),
	        expect.objectContaining({
	          id: "live-status",
	          commands: ["/now --json", "/status --json", "/activity --json", "/queue --json"]
	        }),
	        expect.objectContaining({
	          id: "manual-handoff",
	          commands: CHAT_MANUAL_HANDOFF_COMMANDS,
	          next: CHAT_MANUAL_HANDOFF_COMMANDS
	        }),
        expect.objectContaining({
          id: "release-readiness",
          commands: ["/release checklist --json", "/readiness --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json"]
        }),
        expect.objectContaining({
          id: "actions",
          commands: ["/actions --json", "/context next --json", "/test [command]", "/diff --json", "/undo --json", "/redo --json"]
        }),
        expect.objectContaining({
          id: "receipt-only-detail",
          commands: ["/commands --json", "/workflow list --json", "/workflow m1 --json", "/capabilities --json", "/agents --json", "/society plan --json", "/tasks --json"],
          safety: expect.arrayContaining(["background launch commands are omitted from the default release-v1 path"])
        })
      ]),
      next: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
      safety: {
        receiptOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.workflows).not.toHaveProperty("savedWorkflows");
    expect(parsed.workflows.categories.find((category) => category.id === "manual-handoff")?.commands).not.toContain("/connect messaging --json");
    expect(parsed.workflows.categories.flatMap((category) => category.commands)).not.toContain("/background researcher <task>");
    expect(parsed.workflows.categories.flatMap((category) => category.commands)).not.toContain("/merge-task <id>");
  });

  it("/workflows help prints the saved-workflow tasks and one pointer to the setup receipt", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/workflows help", undefined)).resolves.toBe(true);

    expect(out.text().split("\n").filter((line) => line.trim().length > 0)).toEqual([
      "  Saved workflows: save, run and fix",
      "  Save     .omega/workflows/<name>.workflow.json in this project, or",
      "           $OMEGA_HOME/workflows/<name>.workflow.json (default ~/.omega),",
      "           as the JSON that `omega workflow run` accepts; /exit and start",
      "           omega chat again to register /<name>",
      "  Run      /<name> [input] prints \"Started background workflow bg-1: ...\"",
      "  Follow   /task bg-1 shows steps and errors; /tasks lists every task",
      "  Approve  /workflow-approve bg-1 [--reject --reason <why>] decides one wait;",
      "           with several waits, /task bg-1 lists them: add --approval <id>",
      "  Failed   /workflows shows \"bg-1 failed\" (plus \"at <step>\" when known);",
      "           /task bg-1 shows the error",
      "  Refused  \"Workflow not started: /<name> (<reason>)\"; most add a fix hint",
      "  Fix      omega workflow validate <file> checks the JSON; then /exit, start",
      "           omega chat again and run /<name> [input]",
      "  Missing  omega chat --no-tui prints startup skip notes; with no note,",
      "           check the directory and the .workflow.json suffix",
      "  Setup guides: /recipe list; full receipt (JSON): /workflows --json",
      "  https://docs.futureagi.com/docs/omega/chat/background-tasks#save-and-fix-a-workflow"
    ]);
    expect(out.text()).not.toContain("receipt        omega-chat-workflows/v0");
  });

  it("/workflows explains how to save and run the first workflow", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/workflows", undefined)).resolves.toBe(true);

    expect(out.text().split("\n").filter((line) => line.trim().length > 0)).toEqual([
      "  Saved workflows:",
      "    No saved workflows. Save one at .omega/workflows/<name>.workflow.json,",
      "    restart omega chat, then run /<name>.",
      "  Save, run or fix a saved workflow: /workflows help"
    ]);
  });

  it("rejects invalid /workflows arguments as a typed command error", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/workflows bogus --json", undefined)).resolves.toBe(true);

    expect(JSON.parse(out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/workflows",
        reason: "invalid-arguments",
        valid: expect.arrayContaining(["--json", "help"]),
        examples: expect.arrayContaining(["/workflows --json", "/workflows help", "/workflow list --json", "/workflow m1 --json"])
      })
    });
  });

  it("rejects invalid workflow arguments as typed command errors", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createWorkflowGuideSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/workflow unknown --json", undefined)).resolves.toBe(true);

    expect(JSON.parse(out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        token: "/workflow",
        reason: "invalid-arguments",
        valid: ["context-diff", "first-task", "m1", "acceptance", "list"]
      })
    });
  });

  it("threads latest workflow cockpit evidence through guide, list, inventory, and error receipts", async () => {
    const out = capture();
    const receipt = workflowGuideReceipt();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /workflow m1 --json and /tour --json before claiming guidance readiness.",
      blocker: "needs setup: next action Inspect /workflow m1 --json and /tour --json before claiming guidance readiness.",
      last: expect.objectContaining({ available: true })
    };
    const registry = new ChatSlashRegistry<undefined>();
    const input = {
      io: { stdout: out.stdout },
      json: false,
      getLastWorkflowReceipt: () => receipt
    };
    registry.register(createWorkflowGuideSlashCommand(input));
    registry.register(createWorkflowsSlashCommand(input));

    await expect(registry.dispatch("/workflow m1 --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/workflow list --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/workflows --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/workflow unknown --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/workflows hosted --json", undefined)).resolves.toBe(true);

    const lines = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ workflowGuide: { id: "m1-acceptance", workflowCockpit: expectedWorkflow } });
    expect(lines[1]).toMatchObject({ workflowGuides: { workflowCockpit: expectedWorkflow } });
    expect(lines[2]).toMatchObject({ workflows: { workflowCockpit: expectedWorkflow, modelTurn: false } });
    expect(lines[3]).toMatchObject({ commandError: { token: "/workflow", workflowCockpit: expectedWorkflow } });
    expect(lines[4]).toMatchObject({ commandError: { token: "/workflows", workflowCockpit: expectedWorkflow } });

    const human = capture();
    const humanRegistry = new ChatSlashRegistry<undefined>();
    humanRegistry.register(createWorkflowGuideSlashCommand({
      io: { stdout: human.stdout },
      json: false,
      getLastWorkflowReceipt: () => receipt
    }));

    await expect(humanRegistry.dispatch("/workflow m1", undefined)).resolves.toBe(true);

    expect(human.text()).toContain("cockpit       needs setup: next action Inspect /workflow m1 --json and /tour --json before claiming guidance readiness.");
  });
});

function workflowGuideReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "workflow guide integration work",
      signalCount: 3,
      signals: ["workflow guide", "tour", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-guide",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /workflow m1 --json and /tour --json before claiming guidance readiness."]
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
