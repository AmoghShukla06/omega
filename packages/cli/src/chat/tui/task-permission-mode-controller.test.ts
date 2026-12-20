import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type McpClient,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiStatus } from "./types.js";

// Only a person raises the permission mode: a model plan that names desktop/computer tools never
// does, and `/mode full-access --task` is refused in plan mode and restored when the task ends.
describe("task-only full access in the live controller", () => {
  let workspace: string;
  let omegaHome: string;
  let previousOmegaHome: string | undefined;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-task-mode-ws-"));
    omegaHome = mkdtempSync(path.join(tmpdir(), "omega-task-mode-home-"));
    previousOmegaHome = process.env.OMEGA_HOME;
    process.env.OMEGA_HOME = omegaHome;
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "task-mode",
      env: { OMEGA_HOME: omegaHome },
    });
  });

  afterEach(() => {
    if (previousOmegaHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = previousOmegaHome;
    rmSync(workspace, { recursive: true, force: true });
    rmSync(omegaHome, { recursive: true, force: true });
  });

  it("keeps the session mode when the model plans a desktop action, and still asks about every gated call", async () => {
    let planned = false;
    const executed: string[] = [];
    const mcpClient: McpClient = {
      async listTools() {
        const schema = { type: "object" as const, properties: {} };
        return [
          { name: "computer_click", description: "Click on the desktop.", inputSchema: schema },
          { name: "shell_run", description: "Run a shell command.", inputSchema: schema },
        ];
      },
      async callTool(name) {
        executed.push(name);
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"] as const,
      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.agent.id !== CHAT_AGENT_ID) return { content: "VERDICT: CORRECT" };
        if (!planned) {
          planned = true;
          return {
            content: "",
            toolCalls: [
              { id: "tc_1", name: "desktop_computer_click", arguments: {} },
              { id: "tc_2", name: "desktop_shell_run", arguments: {} },
            ],
          };
        }
        return { content: "done" };
      },
    };
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const ctrl = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace,
        env: { OMEGA_HOME: omegaHome },
        mcpClientFactory: () => mcpClient,
      },
      args: [
        "--model",
        provider.id,
        "--max-retries",
        "0",
        "--no-society-auto",
        "--session",
        "task-mode",
      ],
      workspaceRoot: workspace,
    });
    const handlers: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
      onStatus: (patch) => {
        status.push(patch);
      },
      onApproval: (approval) => {
        approvals.push(approval);
        void ctrl.resolveApproval(approval.id, "deny");
      },
    };

    await ctrl.start(handlers);
    ctrl.setWorkflowMode?.("direct");
    try {
      expect(ctrl.addMcpServer!({ name: "desktop", command: "noop" }).ok).toBe(true);
      expect((await ctrl.reconnectMcp!("desktop")).ok).toBe(true);
      ctrl.submit("click the button, then run the script");
      await vi.waitFor(
        () => {
          expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(
            true,
          );
        },
        { timeout: 20_000 },
      );

      expect(ctrl.permissionMode?.()).toBe("default");
      expect(status.some((frame) => frame.temporaryPermissionMode !== undefined)).toBe(false);
      expect(approvals).toHaveLength(2);
      expect(executed).toEqual([]);

      ctrl.setPermissionMode?.("plan");
      expect(ctrl.setTaskPermissionMode?.("full-access")).toMatchObject({ ok: false });
      expect(ctrl.permissionMode?.()).toBe("plan");

      ctrl.setPermissionMode?.("default");
      expect(ctrl.setTaskPermissionMode?.("full-access")).toEqual({ ok: true });
      expect(ctrl.permissionMode?.()).toBe("full-access");
      status.length = 0;
      ctrl.submit("say done");
      await vi.waitFor(
        () => {
          expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(
            true,
          );
        },
        { timeout: 20_000 },
      );
      expect(ctrl.permissionMode?.()).toBe("default");
    } finally {
      await (ctrl.shutdown?.() ?? Promise.resolve(ctrl.stop()));
    }
  }, 60_000);
});
