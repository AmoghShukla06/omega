import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import * as quickShell from "./input-workflow.js";
import type { ScheduledTask } from "./scheduler.js";
import { resolveScheduledTaskStorePath } from "./scheduler-store.js";
import { ChatApp } from "./tui/App.js";
import { createTrackedInkRenderer } from "./tui/ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./tui/types.js";

const OPERATOR_PROMPT = "Describe the operator fixture.";
const SHELL_PROMPT = "!echo scheduler-fixture";
const SHELL_REFUSAL =
  "Scheduled task skipped: a scheduled task runs prompt text only, so its shell line (!echo) did not run. Next: edit the task in .omega/scheduled-tasks.json to plain prompt text, or type the command yourself.";
const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function runLineChat(
  prompts: string[],
  options: { input?: string[]; isTty?: boolean; args?: string[] } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-scheduled-controls-"));
  const requests: unknown[] = [];
  const output: string[] = [];
  const provider: ModelProvider = {
    id: "fixture-schedule",
    supports: ["text"],
    async generate(request) {
      requests.push(
        [...request.messages].reverse().find((message) => message.role === "user")?.content,
      );
      return { content: "Fixture reply." };
    },
  };
  const file = resolveScheduledTaskStorePath(root);
  async function* input() {
    yield* options.input ?? [OPERATOR_PROMPT, "/exit"];
  }
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const tasks: ScheduledTask[] = prompts.map((prompt, index) => ({
      id: `fixture-${index}`,
      prompt,
      status: "pending",
      fireCount: 0,
      createdAt: 0,
      trigger: { kind: "once", at: 1 },
    }));
    await writeFile(file, JSON.stringify(tasks));
    // Scheduled tasks under .omega fire only in a trusted folder.
    recordDirectoryTrustDecision({
      workspaceRoot: root,
      decision: "trusted",
      sessionId: "scheduler-fixture",
      env: { ...process.env, ...{ OMEGA_HOME: path.join(root, "home") } },
    });
    const code = await chatCommand(
      ["--model", provider.id, "--no-tui", "--no-society-auto", ...(options.args ?? [])],
      {
        workspace: root,
        provider,
        env: { OMEGA_HOME: path.join(root, "home") },
        color: false,
        isTty: options.isTty ?? false,
        stdin: input(),
        stdout: {
          write: (chunk: string) => {
            output.push(chunk);
            return true;
          },
        },
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
      },
    );
    expect(code).toBe(0);
    return { requests, output: output.join("") };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// L4h refuses these scheduled lines before they reach the model (scheduler.ts scheduledPromptRefusal), pinned by
// scheduled-prompt-control-channel.test.ts "scheduledPromptRefusal refuses every class a line-mode surface reads as
// something other than a prompt": ["quit word", "exit"], ["home shortcut key", "3"], ["correction lead-in", "remember: use tabs"].
// A trailing backslash is refused by the same function's one-line rule: `line.endsWith("\\")` -> "a scheduled prompt is one line of plain text".
it.each([
  ["quit", []],
  ["exit", ["--json"]],
  [":q", ["--events", "--json"]],
] as const)(
  "line chat refuses a scheduled %s and exits on the typed token",
  async (token, args) => {
    const run = await runLineChat([token], {
      args: [...args],
      input: [OPERATOR_PROMPT, token, "not delivered"],
    });
    expect(run.requests).toEqual([OPERATOR_PROMPT]);
  },
  30_000,
);

it("line chat refuses scheduled shell lines and still dispatches a typed shell line", async () => {
  const shell = vi.spyOn(quickShell, "handleQuickShell").mockResolvedValue(undefined);
  const run = await runLineChat([` \t${SHELL_PROMPT}`, "!help"], {
    input: ["!echo operator-fixture", OPERATOR_PROMPT, "/exit"],
  });
  expect(shell.mock.calls.map(([argument]) => argument.command)).toEqual(["echo operator-fixture"]);
  expect(run.output.split("\n")).toContain(SHELL_REFUSAL);
  expect(run.output).not.toContain("scheduled task firing: !help");
  expect(run.requests).toEqual([OPERATOR_PROMPT]);
}, 30_000);

it("line chat refuses a scheduled help shortcut and keeps the typed home shortcut", async () => {
  const run = await runLineChat(["help"], { isTty: true, input: ["?", OPERATOR_PROMPT, "/exit"] });
  expect(run.requests).toEqual([OPERATOR_PROMPT]);
  expect(run.output).not.toContain("shortcut help -> /quickstart");
  expect(run.output).toContain("shortcut ? -> /quickstart");
}, 30_000);

it("line chat does not learn a correction from a scheduled prompt", async () => {
  const scheduled = "Remember: the scheduler fixture";
  const typed = "Remember: the operator fixture";
  const run = await runLineChat([scheduled], { args: ["--json"], input: [typed, "/exit"] });
  const records = run.output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(run.requests).toEqual([typed]);
  expect(
    records.filter((record) => record.learned !== undefined).map((record) => record.input),
  ).toEqual([typed]);
}, 30_000);

it("line chat refuses a scheduled trailing backslash and does not join it to the operator's line", async () => {
  const scheduled = "Describe a trailing backslash: \\";
  const run = await runLineChat([scheduled]);
  expect(run.requests).toEqual([OPERATOR_PROMPT]);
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

it("Ink refuses a scheduled shell line and sends queued exit text as a model prompt", async () => {
  let fire: ((prompt: string, origin: "scheduled", taskId: string) => void) | undefined;
  let handlers: TuiEventHandlers | undefined;
  const submit = vi.fn();
  const dispatchSlash = vi.fn();
  const controller: ChatTuiController = {
    start: (events) => {
      handlers = events;
    },
    stop: () => {},
    interrupt: () => {},
    resolveApproval: () => {},
    submit,
    dispatchSlash,
    onScheduledFire: (callback) => {
      fire = callback;
    },
  };
  const ink = render(
    createElement(ChatApp, {
      controller,
      initialStatus: status,
      detectReusableLogins: () => [],
      columns: 100,
    }),
  );
  await expect.poll(() => fire).toBeTypeOf("function");
  fire!(` \t${SHELL_PROMPT}`, "scheduled", "sch_test");
  expect(submit).not.toHaveBeenCalled();
  await expect.poll(() => ink.lastFrame()?.replace(/\s+/g, " ")).toContain(SHELL_REFUSAL);

  handlers!.onStatus({ busy: true, statusLabel: "fixture busy" });
  await expect.poll(() => ink.lastFrame()).toContain("fixture busy");
  fire!(SHELL_PROMPT, "scheduled", "sch_test");
  fire!("exit", "scheduled", "sch_test");
  expect(submit).not.toHaveBeenCalled();
  handlers!.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
  await expect.poll(() => submit.mock.calls).toEqual([["exit"]]);
  expect(dispatchSlash).not.toHaveBeenCalled();
});
