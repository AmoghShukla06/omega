import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import * as scheduler from "./scheduler.js";
import { resolveScheduledTaskStorePath } from "./scheduler-store.js";
import { ChatApp } from "./tui/App.js";
import { createTrackedInkRenderer } from "./tui/ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiStatus } from "./tui/types.js";

const PLAIN_PROMPT = "Describe the fixture.";
const refusalFor = (command: string) =>
  `Scheduled task skipped: a scheduled task runs prompt text only, so its slash command (${command}) did not run. Next: edit the task in .omega/scheduled-tasks.json to plain prompt text, or type the command yourself.`;

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

it("classifies a slash line separately from plain scheduled prompt text", () => {
  // A namespace lookup makes a missing helper an assertion failure, not a module-load error.
  const classify = Reflect.get(scheduler, "scheduledLineRefusal") as
    | ((prompt: string) => string | undefined)
    | undefined;
  expect(typeof classify).toBe("function");
  expect(classify!(" \t/workflow-approve bg-1  ")).toBe(refusalFor("/workflow-approve"));
  expect(classify!(PLAIN_PROMPT)).toBeUndefined();
  expect(classify!("Describe the /help command.")).toBeUndefined();
});

it("line chat reports a skipped scheduled slash line but still runs a plain scheduled prompt", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-schedule-line-fixture-"));
  const requests: unknown[] = [];
  const provider: ModelProvider = {
    id: "fixture-schedule",
    supports: ["text"],
    async generate(request) {
      requests.push(
        [...request.messages].reverse().find((message) => message.role === "user")?.content,
      );
      return { content: "The synthetic prompt ran." };
    },
  };
  const output: string[] = [];
  const file = resolveScheduledTaskStorePath(root);
  async function* input() {
    yield "/exit";
  }
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const tasks: readonly scheduler.ScheduledTask[] = ["/help", PLAIN_PROMPT].map(
      (prompt, index) => ({
        id: `fixture-${index}`,
        prompt,
        status: "pending",
        fireCount: 0,
        createdAt: 0,
        trigger: { kind: "once", at: 1 },
      }),
    );
    await writeFile(file, JSON.stringify(tasks));
    // Scheduled tasks under .omega fire only in a trusted folder.
    recordDirectoryTrustDecision({
      workspaceRoot: root,
      decision: "trusted",
      sessionId: "scheduler-fixture",
      env: { ...process.env, ...{ OMEGA_HOME: path.join(root, "home") } },
    });
    await chatCommand(["--model", provider.id, "--no-tui", "--no-society-auto"], {
      workspace: root,
      provider,
      env: { OMEGA_HOME: path.join(root, "home") },
      color: false,
      isTty: false,
      stdin: input(),
      stdout: {
        write: (chunk: string) => {
          output.push(chunk);
          return true;
        },
      },
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
    });
    expect(requests).toContain(PLAIN_PROMPT);
    expect(requests).not.toContain("/help");
    expect(output.join("")).not.toContain("scheduled task firing: /help");
    expect(output.join("").split("\n")).toContain(refusalFor("/help"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

const status: TuiStatus = {
  model: "fixture",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

it("Ink reports a skipped scheduled slash line without dispatching or submitting it", async () => {
  let fire: ((prompt: string, origin: "scheduled", taskId: string) => void) | undefined;
  const submit = vi.fn();
  const dispatchSlash = vi.fn();
  const controller: ChatTuiController = {
    start: () => {},
    stop: () => {},
    interrupt: () => {},
    resolveApproval: () => {},
    submit,
    dispatchSlash,
    onScheduledFire: (handler) => {
      fire = handler;
    },
  };
  const ink = render(
    <ChatApp
      controller={controller}
      initialStatus={status}
      detectReusableLogins={() => []}
      columns={100}
    />,
  );
  await expect.poll(() => fire).toBeTypeOf("function");
  fire!("/help", "scheduled", "sch_test");
  expect.soft(submit).not.toHaveBeenCalled();
  expect.soft(dispatchSlash).not.toHaveBeenCalled();
  await expect.poll(() => ink.lastFrame()?.replace(/\s+/g, " ")).toContain(refusalFor("/help"));

  fire!(PLAIN_PROMPT, "scheduled", "sch_test");
  expect(submit.mock.calls).toEqual([[PLAIN_PROMPT]]);
  expect(dispatchSlash).not.toHaveBeenCalled();
});
