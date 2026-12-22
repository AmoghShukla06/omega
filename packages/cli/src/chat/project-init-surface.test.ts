import type { MemoryRecord, MemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  createProjectInitSlashCommand,
  type ProjectInitSandbox
} from "./project-init-surface.js";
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

describe("project init surface", () => {
  it("threads latest workflow cockpit evidence through init receipts and errors", async () => {
    const receipt = projectInitWorkflowReceipt();
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createProjectInitSlashCommand({
      sandbox: projectSandbox(),
      memory: memoryStore(),
      agentId: "fixture-agent",
      projectId: "fixture-project",
      io: { stdout: out.stdout },
      json: false,
      getLastWorkflowReceipt: () => receipt
    }));

    await expect(registry.dispatch("/init --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/init", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/init now --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text().split("\n").find((line) => line.includes("\"projectInit\""))!) as {
      projectInit: {
        workflow: {
          summary: string;
          blocker: string;
          last: { available: boolean };
        };
        safety: { modelTurn: boolean; writes: boolean };
      };
    };
    expect(parsed.projectInit.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /init --json before claiming project-memory readiness.",
      blocker: "needs setup: next action Inspect /init --json before claiming project-memory readiness.",
      last: { available: true }
    });
    expect(parsed.projectInit.safety).toMatchObject({ modelTurn: false, writes: true });
    expect(out.text()).toContain("Workflow: needs setup: next action Inspect /init --json before claiming project-memory readiness.");

    const error = JSON.parse(out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"))!) as {
      commandError: {
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(error.commandError.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /init --json before claiming project-memory readiness.",
      last: { available: true }
    });
  });

  it("offers and writes a reviewed AGENTS.md when absent after user confirmation", async () => {
    const out = capture();
    const written = new Map<string, string>();
    const confirms: { overwrite: boolean; preview: string }[] = [];
    const registry = new ChatSlashRegistry<undefined>();
    const sandbox: ProjectInitSandbox = {
      listFiles: async (target) => {
        if (target === ".") return ["src", "package.json"];
        if (target === "src") return [];
        throw new Error("not a dir");
      },
      readFile: async (target) => {
        if (target === "package.json") return '{"name":"demo-app","scripts":{"test":"vitest run"}}\n';
        if (written.has(target)) return written.get(target)!;
        throw new Error("not found");
      },
      writeFile: async (target, content) => {
        written.set(target, content);
      }
    };
    registry.register(createProjectInitSlashCommand({
      sandbox,
      memory: memoryStore(),
      agentId: "fixture-agent",
      projectId: "demo-app",
      io: { stdout: out.stdout },
      json: false,
      confirmWriteAgentsMd: async (req) => {
        confirms.push({ overwrite: req.overwrite, preview: req.proposedContent });
        return true;
      }
    }));

    await expect(registry.dispatch("/init", undefined)).resolves.toBe(true);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]!.overwrite).toBe(false);
    expect(confirms[0]!.preview).toContain("# AGENTS.md — demo-app");
    expect(written.get("AGENTS.md")).toContain("vitest run");
    expect(out.text()).toContain("AGENTS.md: created after review");
  });

  it("never overwrites an existing AGENTS.md without asking, and preserves it when declined", async () => {
    const out = capture();
    const existingBody = "# Custom rules\nKeep existing AGENTS.md intact.\n";
    let currentContent = existingBody;
    const registry = new ChatSlashRegistry<undefined>();
    const sandbox: ProjectInitSandbox = {
      listFiles: async (target) => {
        if (target === ".") return ["src", "package.json", "AGENTS.md"];
        if (target === "src") return [];
        throw new Error("not a dir");
      },
      readFile: async (target) => {
        if (target === "package.json") return '{"name":"existing-app"}\n';
        if (target === "AGENTS.md") return currentContent;
        throw new Error("not found");
      },
      writeFile: async (target, content) => {
        if (target === "AGENTS.md") currentContent = content;
      }
    };
    let allowOverwrite = false;
    registry.register(createProjectInitSlashCommand({
      sandbox,
      memory: memoryStore(),
      agentId: "fixture-agent",
      projectId: "existing-app",
      io: { stdout: out.stdout },
      json: false,
      confirmWriteAgentsMd: async () => allowOverwrite
    }));

    // 1. Even with --agents --yes, existing AGENTS.md must not be overwritten without --overwrite or interactive confirmation.
    await expect(registry.dispatch("/init --agents --yes", undefined)).resolves.toBe(true);
    expect(currentContent).toBe(existingBody);

    // 2. Interactive overwrite declined -> preserved!
    await expect(registry.dispatch("/init --agents --overwrite", undefined)).resolves.toBe(true);
    expect(currentContent).toBe(existingBody);
    expect(out.text()).toContain("kept existing file untouched (overwrite declined)");

    // 3. Interactive overwrite explicitly approved -> updated cleanly!
    allowOverwrite = true;
    await expect(registry.dispatch("/init --agents --overwrite", undefined)).resolves.toBe(true);
    expect(currentContent).toContain("# AGENTS.md — existing-app");
    expect(out.text()).toContain("AGENTS.md: overwritten after explicit confirmation");
  });
});

function projectSandbox(): ProjectInitSandbox {
  return {
    listFiles: async (target) => {
      if (target === ".") {
        return ["src", "package.json", "AGENTS.md"];
      }
      if (target === "src") {
        return [];
      }
      throw new Error("not a directory");
    },
    readFile: async (target) => {
      if (target === "package.json") {
        return "{\"name\":\"fixture-project\"}\n";
      }
      if (target === "AGENTS.md") {
        return "Always inspect workflow evidence before claiming readiness.\n";
      }
      throw new Error("not found");
    }
  };
}

function memoryStore(): MemoryStore {
  const records: MemoryRecord[] = [];
  return {
    put: async (record) => {
      const now = "2026-06-20T00:00:00.000Z";
      const next: MemoryRecord = {
        ...record,
        id: `memory-${records.length + 1}`,
        createdAt: now,
        updatedAt: now
      };
      records.push(next);
      return next;
    },
    search: async () => [],
    list: async () => records,
    delete: async () => false
  };
}

function projectInitWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "project initialization needs organism evidence",
      signalCount: 3,
      signals: ["memory", "setup", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-init",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /init --json before claiming project-memory readiness."]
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
