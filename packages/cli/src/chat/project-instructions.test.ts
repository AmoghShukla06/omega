import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  collectProjectInstructionSnapshot,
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

  it("fresh snapshots pick up an instruction-file edit", () => {
    const root = workspaceWithAgentsMd();
    const input = { workspaceRoot: root, config, trustAllowsFileInstructions: true };
    const before = collectProjectInstructionSnapshot(input);
    writeFileSync(path.join(root, "AGENTS.md"), "# Updated rules\\nRe-read the current workspace before acting.");
    const after = collectProjectInstructionSnapshot(input);
    expect(before.text).toContain("Always run the deploy script");
    expect(after.text).toContain("Re-read the current workspace before acting.");
    expect(after.text).not.toContain("Always run the deploy script");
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
