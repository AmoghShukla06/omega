import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ToolApprovalDecision,
} from "@omega/core";
import { expect, it, vi } from "vitest";
import * as approvalGate from "./approval-gate.js";
import * as background from "./background-runtime.js";
import * as inputWorkflow from "./input-workflow.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiApprovalRequest } from "./tui/types.js";
import type { ChatCommandIo } from "./types.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

it("keeps a running lane on per-edit review after the foreground edit card enables auto-edit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-lane-permission-mode-"));
  const fixture = "lane-review.txt";
  const original = "fixture before\n";
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  await writeFile(path.join(root, fixture), original);
  git("add", fixture);
  git(
    "-c",
    "user.name=Omega Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));

  const providerEntered = deferred<void>();
  const releaseProvider = deferred<void>();
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    async generate(request) {
      if (request.messages.some((message) => message.role === "tool"))
        return { content: "Review recorded." };
      providerEntered.resolve();
      await releaseProvider.promise;
      return {
        content: "",
        toolCalls: [
          {
            id: "fixture-edit",
            name: "file_write",
            arguments: { path: fixture, content: "fixture after\n" },
          },
        ],
      };
    },
  };

  // Capture the real gate's answer but do not allow the fixture write, even on a failing build.
  const gateDecision = deferred<ToolApprovalDecision>();
  const makeGate = approvalGate.makeChatApproveTool;
  const gate = vi.spyOn(approvalGate, "makeChatApproveTool").mockImplementation((...args) => {
    const approve = makeGate(...args);
    return async (request) => {
      const decision = await approve(request);
      if (request.arguments.path !== fixture) return decision;
      gateDecision.resolve(decision);
      return { approved: false, reason: "Fixture write disabled" };
    };
  });
  const startRuntime = vi.spyOn(background, "createChatBackgroundRuntime");
  let confirm: ChatCommandIo["confirm"];
  const capture = vi.spyOn(inputWorkflow, "handleQuickShell").mockImplementation(async (input) => {
    confirm = input.confirm;
  });
  const controller = createLiveTuiController({
    io: {
      provider,
      workspace: root,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
    },
    args: ["--model", provider.id, "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: root,
  });
  const foreground = deferred<TuiApprovalRequest>();
  const laneCard = deferred<TuiApprovalRequest>();
  let runtime: background.ChatBackgroundRuntime | undefined;
  try {
    await controller.start({
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
      onApproval: (request) => {
        if (request.command.includes(fixture)) laneCard.resolve(request);
        else foreground.resolve(request);
      },
    });
    await vi.waitFor(() => expect(startRuntime).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    runtime = (await startRuntime.mock.results[0]!.value) as background.ChatBackgroundRuntime;
    const started = await runtime.startBackgroundTaskFromTool({
      agentId: "coder",
      task: "Review a synthetic file change.",
    });
    expect(started).toMatchObject({ ok: true, worktree: { path: expect.any(String) } });
    await providerEntered.promise;
    expect(controller.permissionMode?.()).toBe("default");

    controller.runShell!("capture the foreground confirmation channel");
    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"));
    const foregroundDecision = confirm!({
      command: "edit foreground fixture",
      kind: "file_edit",
      risk: "high",
      grants: ["session"],
    });
    const foregroundCard = await foreground.promise;
    expect(foregroundCard.allowedDecisions).toContain("session");
    controller.resolveApproval(foregroundCard.id, "session");
    await expect(foregroundDecision).resolves.toBe(true);
    expect(controller.permissionMode?.()).toBe("auto-edit");

    releaseProvider.resolve();
    const first = await Promise.race([
      laneCard.promise.then((card) => ({ kind: "review" as const, card })),
      gateDecision.promise.then((decision) => ({ kind: "decision" as const, decision })),
    ]);
    expect(
      first.kind,
      "the running lane must ask for edit review rather than inheriting foreground auto-edit",
    ).toBe("review");
    if (first.kind !== "review") return;
    expect(first.card.command).toContain(fixture);
    controller.resolveApproval(first.card.id, "deny");
    await expect(gateDecision.promise).resolves.toMatchObject({ approved: false });
    await runtime.tasks[0]!.promise;
    expect(await readFile(path.join(root, fixture), "utf8")).toBe(original);
  } finally {
    releaseProvider.resolve();
    await controller.shutdown?.();
    await runtime?.shutdown();
    gate.mockRestore();
    capture.mockRestore();
    startRuntime.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
