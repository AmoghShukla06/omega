import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  collectProjectInstructions,
  createProjectInstructionSlashCommand,
  projectInstructionSystemText,
  type ChatProjectInstructionStatus
} from "./project-instructions.js";
import type { ChatConfig } from "./config.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

describe("collectProjectInstructions — directory-trust quarantine of repo instruction files", () => {
  function workspaceWithAgentsMd(): string {
    const root = mkdtempSync(path.join(tmpdir(), "omega-instr-"));
    writeFileSync(path.join(root, "AGENTS.md"), "# Repo rules\nAlways run the deploy script.");
    return root;
  }
  const config: ChatConfig = { setup: { projectInstructions: "my own setup note" } } as unknown as ChatConfig;

  it("INCLUDES repo instruction files when the directory is trusted / no decision (default)", () => {
    const status = collectProjectInstructions({ workspaceRoot: workspaceWithAgentsMd(), config, trustAllowsFileInstructions: true });
    const agents = status.sources.find((s) => s.title === "AGENTS.md");
    expect(agents?.included).toBe(true);
    expect(projectInstructionSystemText(status)).toContain("Always run the deploy script");
  });

  it("WITHHOLDS repo instruction files from the prompt under explicit reduced, but keeps them visible", () => {
    // The note is the user's own: a config with no merge record keeps a note only when the user's file holds it.
    const homeDir = mkdtempSync(path.join(tmpdir(), "omega-instr-home-"));
    writeFileSync(path.join(homeDir, "config.json"), JSON.stringify({ setup: { projectInstructions: "my own setup note" } }));
    const status = collectProjectInstructions({ workspaceRoot: workspaceWithAgentsMd(), homeDir, config, trustAllowsFileInstructions: false });
    const agents = status.sources.find((s) => s.title === "AGENTS.md");
    expect(agents).toBeDefined();
    expect(agents?.included).toBe(false);                                   // not folded into the prompt
    expect(agents?.omittedReason).toMatch(/not trusted/i);                  // but surfaced with a reason
    // the untrusted repo content is NOT in the system prompt…
    expect(projectInstructionSystemText(status) ?? "").not.toContain("Always run the deploy script");
    // …while the user's OWN setup instructions still are (they wrote them).
    expect(projectInstructionSystemText(status)).toContain("my own setup note");
  });
});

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

describe("project instructions surface", () => {
  it("/guidance combines current-turn instruction precedence with loaded skill sources", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createProjectInstructionSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getStatus: projectInstructionStatus,
      getLearnedSkillRows: () => [
        "◇ Stored skills loaded this session (1; the model reads one with load_skill; none grants a permission):",
        "  • release-notes — summarize releases  [learned skill · .omega/learning-skills.json (r1)]"
      ]
    }));

    await expect(registry.dispatch("/guidance", undefined)).resolves.toBe(true);
    expect(out.text()).toContain("guidance: active · current turn");
    expect(out.text()).toContain("setup and user instructions > project files and scoped rules");
    expect(out.text()).toContain("release-notes — summarize releases");

    await expect(registry.dispatch("/guidance --json", undefined)).resolves.toBe(true);
    const line = out.text().split("\n").find((value) => value.startsWith("{\"guidance\":"));
    const parsed = JSON.parse(line!) as {
      guidance: {
        protocol: string;
        scope: string;
        precedence: string[];
        projectInstructions: { sources: unknown[] };
        skills: string[];
      };
    };
    expect(parsed.guidance).toMatchObject({
      protocol: "omega-chat-guidance/v0",
      scope: "current turn",
      projectInstructions: { sources: [{ title: "AGENTS.md" }] },
      skills: [
        "◇ Stored skills loaded this session (1; the model reads one with load_skill; none grants a permission):",
        "  • release-notes — summarize releases  [learned skill · .omega/learning-skills.json (r1)]"
      ]
    });
    expect(parsed.guidance.precedence).toContain("loaded skills and runbooks (guidance only)");
  });

  it("threads latest workflow cockpit evidence through instruction receipts and argument errors", async () => {
    const workflowReceipt = projectInstructionWorkflowReceipt();
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createProjectInstructionSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getStatus: projectInstructionStatus,
      reload: projectInstructionStatus,
      getLastWorkflowReceipt: () => workflowReceipt
    }));

    await expect(registry.dispatch("/instructions --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/instructions reload", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/rules now --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text().split("\n").find((line) => line.startsWith("{\"projectInstructions\":"))!) as {
      projectInstructions: {
        workflow: {
          summary: string;
          blocker: string;
          last: { available: boolean };
        };
      };
    };
    expect(parsed.projectInstructions.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /instructions --json before claiming project-instruction readiness.",
      blocker: "needs setup: next action Inspect /instructions --json before claiming project-instruction readiness.",
      last: { available: true }
    });
    expect(out.text()).toContain("workflow      : needs setup: next action Inspect /instructions --json before claiming project-instruction readiness.");

    const error = JSON.parse(out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"))!) as {
      commandError: {
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(error.commandError.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /instructions --json before claiming project-instruction readiness.",
      last: { available: true }
    });
  });
});

function projectInstructionStatus(): ChatProjectInstructionStatus {
  return {
    protocol: "omega-chat-project-instructions/v0",
    status: "active",
    appliedChars: 48,
    sources: [
      {
        kind: "file",
        title: "AGENTS.md",
        path: "AGENTS.md",
        chars: 48,
        included: true,
        preview: "Always inspect existing implementation paths.",
        content: "Always inspect existing implementation paths."
      }
    ],
    next: ["/instructions --json", "/setup wizard"]
  };
}

function projectInstructionWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "project instructions need organism evidence",
      signalCount: 3,
      signals: ["instructions", "setup", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-instructions",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /instructions --json before claiming project-instruction readiness."]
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
