import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createSafetyControlSlashCommands } from "./safety-controls-surface.js";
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

function safetySurface(options: { readonly json?: boolean; readonly workflowReceipt?: ChatWorkflowTurnReceipt } = {}) {
  const out = capture();
  const state = createDefaultChatOperatorState();
  const registry = new ChatSlashRegistry<void>().registerAll(createSafetyControlSlashCommands<void>({
    io: { stdout: out.stdout },
    json: options.json ?? false,
    workspaceRoot: "/workspace",
    state,
    ...(options.workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => options.workflowReceipt } : {})
  }));
  return { out, state, registry };
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
  return text
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function safetyMetadata(writes: boolean): Record<string, unknown> {
  return {
    protocol: "omega-chat-safety-control/v0",
    scope: "session",
    sessionOnly: true,
    persistent: false,
    expires: "session-end",
    writes,
    modelTurn: false
  };
}

function safetyRisk(
  target: "command-prefix" | "read-root" | "write-root",
  classification: "low" | "moderate" | "high" | "critical",
  factors: readonly string[],
  warningCodes: readonly string[] = []
): Record<string, unknown> {
  return {
    target,
    classification,
    factors,
    warnings: warningCodes.map((code) => expect.objectContaining({ code }))
  };
}

describe("safety controls chat surface", () => {
  it("lists, adds, revokes, and clears approval prefixes with JSON receipts", async () => {
    const surface = safetySurface();
    for (const line of [
      "/approve",
      "/approve --json",
      "/approve chmod 777 --json",
      "/approve git push --force --json",
      "/approve list --json",
      "/approve revoke chmod 777 --json",
      "/approve clear --json",
      "/approve list --json"
    ]) {
      await expect(surface.registry.dispatch(line, undefined)).resolves.toBe(true);
    }

    expect(parseJsonLines(surface.out.text())).toEqual([
      { approve: { ...safetyMetadata(false), action: "list", approvals: 0, approvedCommands: [] } },
      {
        approve: {
          ...safetyMetadata(true),
          action: "add",
          command: "chmod 777",
          risk: safetyRisk("command-prefix", "high", ["world_writable_chmod"], ["destructive-looking-prefix"]),
          approvals: 1,
          approvedCommands: ["chmod 777"]
        }
      },
      {
        approve: {
          ...safetyMetadata(true),
          action: "add",
          command: "git push --force",
          risk: safetyRisk("command-prefix", "high", ["git_force_push", "git_push"], ["destructive-looking-prefix"]),
          approvals: 2,
          approvedCommands: ["chmod 777", "git push --force"]
        }
      },
      {
        approve: {
          ...safetyMetadata(false),
          action: "list",
          approvals: 2,
          approvedCommands: ["chmod 777", "git push --force"]
        }
      },
      {
        approve: {
          ...safetyMetadata(true),
          action: "revoke",
          command: "chmod 777",
          removed: 1,
          approvals: 1
        }
      },
      { approve: { ...safetyMetadata(true), action: "clear", cleared: 1, approvals: 0 } },
      { approve: { ...safetyMetadata(false), action: "list", approvals: 0, approvedCommands: [] } }
    ]);
    expect(surface.state.approvedCommandPrefixes).toEqual([]);
  });

  it("threads latest workflow cockpit evidence through approval and read-root receipts", async () => {
    const workflowReceipt = safetyControlWorkflowReceipt();
    const surface = safetySurface({ workflowReceipt });

    await expect(surface.registry.dispatch("/approve list --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/approve git status --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/sandbox-add-read-dir ../shared --json", undefined)).resolves.toBe(true);

    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /approve list --json and /sandbox-add-read-dir before changing safety controls.",
      blocker: "needs setup: next action Inspect /approve list --json and /sandbox-add-read-dir before changing safety controls.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    };
    expect(parseJsonLines(surface.out.text())).toMatchObject([
      { approve: { action: "list", workflow: expectedWorkflow } },
      { approve: { action: "add", command: "git status", workflow: expectedWorkflow } },
      { sandboxAddReadDir: { path: "/shared", workflow: expectedWorkflow } }
    ]);

    const human = safetySurface({ workflowReceipt });
    await expect(human.registry.dispatch("/approve list", undefined)).resolves.toBe(true);
    await expect(human.registry.dispatch("/add-dir docs", undefined)).resolves.toBe(true);
    expect(human.out.text()).toContain("workflow: needs setup: next action Inspect /approve list --json and /sandbox-add-read-dir before changing safety controls.");
  });

  it("preserves literal middle --json in approval prefixes while boundary tokens control JSON receipts", async () => {
    const surface = safetySurface();

    await expect(surface.registry.dispatch("/approve npm --json test --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/approve revoke npm --json test --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        approve: {
          ...safetyMetadata(true),
          action: "add",
          command: "npm --json test",
          risk: safetyRisk("command-prefix", "low", []),
          approvals: 1,
          approvedCommands: ["npm --json test"]
        }
      },
      {
        approve: {
          ...safetyMetadata(true),
          action: "revoke",
          command: "npm --json test",
          removed: 1,
          approvals: 0
        }
      }
    ]);
    expect(surface.state.approvedCommandPrefixes).toEqual([]);
  });

  it("preserves literal middle --json in sandbox read directories while boundary tokens control JSON receipts", async () => {
    const surface = safetySurface();

    await expect(surface.registry.dispatch("/sandbox-add-read-dir project --json notes --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        sandboxAddReadDir: {
          ...safetyMetadata(true),
          path: "/workspace/project --json notes",
          activeNow: true,
          access: "read-list",
          writeAccess: false,
          risk: safetyRisk("read-root", "low", []),
          note: "active for read/list operations in this process; write/delete/run stay confined to the workspace"
        }
      }
    ]);
    expect(surface.state.extraReadDirs).toEqual(["/workspace/project --json notes"]);
  });

  it("grants an explicit writable root separately from read-only roots", async () => {
    const surface = safetySurface();

    await expect(surface.registry.dispatch("/add-dir --write ../backend --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        sandboxAddWriteDir: {
          ...safetyMetadata(true),
          path: "/backend",
          activeNow: true,
          access: "read-list-write",
          writeAccess: true,
          risk: safetyRisk("write-root", "moderate", ["outside_workspace"]),
          note: "active for file read/list/write/delete operations in this process; shell commands remain confined to the primary workspace"
        }
      }
    ]);
    expect(surface.state.extraWritableDirs).toEqual(["/backend"]);
    expect(surface.state.extraReadDirs).toEqual([]);
  });

  it("reports extra read directories outside the workspace as active read-list roots", async () => {
    const surface = safetySurface();

    await expect(surface.registry.dispatch("/add-dir ../shared --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        sandboxAddReadDir: {
          ...safetyMetadata(true),
          path: "/shared",
          activeNow: true,
          access: "read-list",
          writeAccess: false,
          risk: safetyRisk("read-root", "moderate", ["outside_workspace"]),
          note: "active for read/list operations in this process; write/delete/run stay confined to the workspace"
        }
      }
    ]);
    expect(surface.state.extraReadDirs).toEqual(["/shared"]);
  });

  it("flags broad and destructive-looking approval prefixes while storing the same prefix text", async () => {
    const surface = safetySurface();

    await expect(surface.registry.dispatch("/approve rm --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/approve find . -delete --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        approve: expect.objectContaining({
          ...safetyMetadata(true),
          action: "add",
          command: "rm",
          risk: safetyRisk("command-prefix", "high", ["broad_command_prefix"], ["broad-command-prefix"]),
          approvals: 1,
          approvedCommands: ["rm"]
        })
      },
      {
        approve: expect.objectContaining({
          ...safetyMetadata(true),
          action: "add",
          command: "find . -delete",
          risk: safetyRisk("command-prefix", "high", ["find_delete", "unknown_destructive_shape"], ["destructive-looking-prefix"]),
          approvals: 2,
          approvedCommands: ["rm", "find . -delete"]
        })
      }
    ]);
    expect(surface.state.approvedCommandPrefixes).toEqual(["rm", "find . -delete"]);
  });

  it("flags filesystem-root read dirs as broad session-only read roots while storing the same root", async () => {
    const surface = safetySurface();

    await expect(surface.registry.dispatch("/sandbox-add-read-dir / --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        sandboxAddReadDir: expect.objectContaining({
          ...safetyMetadata(true),
          path: "/",
          activeNow: true,
          access: "read-list",
          writeAccess: false,
          risk: safetyRisk("read-root", "critical", ["filesystem_root"], ["broad-read-root"])
        })
      }
    ]);
    expect(surface.state.extraReadDirs).toEqual(["/"]);
  });

  it("keeps approval prefixes unique and bounded", async () => {
    const surface = safetySurface({ json: true });
    await surface.registry.dispatch("/approve npm test", undefined);
    await surface.registry.dispatch("/approve npm test", undefined);
    for (let index = 0; index < 22; index += 1) {
      await surface.registry.dispatch(`/approve command ${index}`, undefined);
    }

    expect(surface.state.approvedCommandPrefixes).toHaveLength(20);
    expect(surface.state.approvedCommandPrefixes).not.toContain("npm test");
    expect(surface.state.approvedCommandPrefixes.at(-1)).toBe("command 21");
  });

  it("reports missing sandbox paths as typed JSON command errors without mutating read dirs", async () => {
    const surface = safetySurface();
    surface.state.extraReadDirs.push("/already-allowed");

    await expect(surface.registry.dispatch("/sandbox-add-read-dir --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/sandbox-add-read-dir --json",
          token: "/sandbox-add-read-dir",
          reason: "invalid-arguments",
          args: "--json",
          detail: "missing path",
          next: {
            help: "/help sandbox-add-read-dir",
            commandsJson: "/commands sandbox-add-read-dir --json"
          }
        })
      }
    ]);
    expect(surface.state.extraReadDirs).toEqual(["/already-allowed"]);
  });

  it("reports missing /add-dir alias paths with alias-specific usage without mutating read dirs", async () => {
    const surface = safetySurface();
    surface.state.extraReadDirs.push("/already-allowed");

    await expect(surface.registry.dispatch("/add-dir --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/add-dir --json",
          token: "/add-dir",
          reason: "invalid-arguments",
          args: "--json",
          detail: "missing path",
          valid: ["/add-dir <path>", "/sandbox-add-read-dir <path>", "--json"],
          next: {
            help: "/help add-dir",
            commandsJson: "/commands add-dir --json"
          }
        })
      }
    ]);
    expect(surface.state.extraReadDirs).toEqual(["/already-allowed"]);
  });

  it("reports non-matching approval revokes without mutating approvals", async () => {
    const surface = safetySurface();
    surface.state.approvedCommandPrefixes.push("npm run deploy");

    await expect(surface.registry.dispatch("/approve revoke git push --json", undefined)).resolves.toBe(true);

    expect(parseJsonLines(surface.out.text())).toEqual([
      {
        approve: {
          ...safetyMetadata(false),
          action: "revoke",
          command: "git push",
          removed: 0,
          approvals: 1
        }
      }
    ]);
    expect(surface.state.approvedCommandPrefixes).toEqual(["npm run deploy"]);
  });

  it("reports missing revoke targets as typed JSON command errors without mutating approvals", async () => {
    const surface = safetySurface();
    await surface.registry.dispatch("/approve npm run deploy --json", undefined);
    await surface.registry.dispatch("/approve revoke --json", undefined);

    expect(parseJsonLines(surface.out.text()).at(-1)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/approve revoke --json",
        token: "/approve",
        reason: "invalid-arguments",
        args: "revoke --json",
        detail: "missing command prefix to revoke",
        next: {
          help: "/help approve",
          commandsJson: "/commands approve --json"
        }
      })
    });
    expect(surface.state.approvedCommandPrefixes).toEqual(["npm run deploy"]);
  });

  it("prints human safety command errors without mutating state", async () => {
    const sandbox = safetySurface();
    await expect(sandbox.registry.dispatch("/sandbox-add-read-dir", undefined)).resolves.toBe(true);

    expect(sandbox.out.text()).toContain("Command not run: /sandbox-add-read-dir missing path.");
    expect(sandbox.out.text()).toContain("Arguments: none");
    expect(sandbox.out.text()).toContain("Search: /help sandbox-add-read-dir");
    expect(sandbox.state.extraReadDirs).toEqual([]);

    const approve = safetySurface();
    approve.state.approvedCommandPrefixes.push("npm run deploy");
    await expect(approve.registry.dispatch("/approve revoke", undefined)).resolves.toBe(true);

    expect(approve.out.text()).toContain("Command not run: /approve missing command prefix to revoke.");
    expect(approve.out.text()).toContain("Arguments: revoke");
    expect(approve.out.text()).toContain("Search: /help approve");
    expect(approve.state.approvedCommandPrefixes).toEqual(["npm run deploy"]);
  });
});

function safetyControlWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "safety control integration work",
      signalCount: 3,
      signals: ["approve", "sandbox", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-safety-control",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /approve list --json and /sandbox-add-read-dir before changing safety controls."]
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
