import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import * as inputWorkflow from "./input-workflow.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiApprovalRequest } from "./tui/types.js";
import type { ChatCommandIo } from "./types.js";

it("a lane edit card cannot switch the foreground permission mode", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-lane-edit-card-"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  let confirm: ChatCommandIo["confirm"];
  const capture = vi.spyOn(inputWorkflow, "handleQuickShell").mockImplementation(async (input) => {
    confirm = input.confirm;
  });
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "fixture" }),
  };
  const controller = createLiveTuiController({
    io: {
      provider,
      workspace: root,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
    },
    args: ["--model", provider.id],
    workspaceRoot: root,
  });
  try {
    const approvals: TuiApprovalRequest[] = [];
    await controller.start({
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (request) => {
        approvals.push(request);
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    });
    controller.runShell!("capture the confirmation channel");
    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"), { timeout: 15_000 });
    expect(controller.permissionMode?.()).toBe("default");
    const pending = confirm!({
      command: "edit fixture.txt",
      risk: "high",
      kind: "file_edit",
      origin: "background lane bg-1 · Coder",
      grants: ["session"],
    });
    await vi.waitFor(() => expect(approvals).toHaveLength(1));
    controller.resolveApproval(approvals[0]!.id, "session");
    expect(await pending).toBe(true);
    expect(controller.permissionMode?.()).toBe("default");
    expect(approvals[0]!.allowedDecisions).toEqual(["deny", "once"]);
  } finally {
    await controller.shutdown?.();
    capture.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
