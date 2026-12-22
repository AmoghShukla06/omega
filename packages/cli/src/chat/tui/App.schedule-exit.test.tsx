/** Leaving full-screen chat with schedules only this chat holds: the real App and controller, `/schedule` and `/exit` typed. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { ChatApp } from "./App.js";
import { createLiveTuiController } from "./live-controller.js";

const scratches: string[] = [];
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  for (const scratch of scratches.splice(0)) rmSync(scratch, { recursive: true, force: true });
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function scheduleThenExit(decision: "trusted" | "reduced"): Promise<string> {
  const scratch = mkdtempSync(path.join(tmpdir(), "omega-tui-schedule-exit-"));
  scratches.push(scratch);
  const workspaceRoot = path.join(scratch, "workspace");
  mkdirSync(workspaceRoot);
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(scratch, "brain"));
  const env = process.env;
  recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId: "schedule-exit", env });
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "unused" }),
  };
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
    args: ["--model", provider.id, "--session", "schedule-exit", "--no-society-auto"],
    workspaceRoot,
  });
  const status = {
    model: "fixture",
    workspace: workspaceRoot,
    gitBranch: "main",
    sandbox: false,
    tools: 0,
    turn: 0,
    sessionId: "schedule-exit",
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: false,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
  };
  const { lastFrame, stdin, frames } = render(
    <ChatApp
      controller={controller}
      initialStatus={status}
      columns={120}
      workspaceRoot={workspaceRoot}
      env={env}
    />,
  );
  const enter = async (line: string): Promise<void> => {
    stdin.write(line);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line), { timeout: 10_000 });
    await pause(300);
    stdin.write("\r");
  };
  try {
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"), { timeout: 10_000 });
    await enter("/schedule in 10m again");
    await vi.waitFor(() => expect(frames.join("\n")).toMatch(/scheduled sch_/), {
      timeout: 10_000,
    });
    await enter("/exit");
    await pause(1_000);
    return frames.join("\n");
  } finally {
    await controller.shutdown?.();
  }
}

describe("leaving full-screen chat with a pending schedule", () => {
  it("says the task will not run when the folder is not trusted, also after no turn", async () => {
    expect(await scheduleThenExit("reduced")).toContain(
      "1 scheduled task will not run: in a folder you have not trusted, schedules end with the chat.",
    );
  }, 60_000);

  it("is silent in a trusted folder, whose file keeps the task", async () => {
    expect(await scheduleThenExit("trusted")).not.toContain("will not run");
  }, 60_000);
});
