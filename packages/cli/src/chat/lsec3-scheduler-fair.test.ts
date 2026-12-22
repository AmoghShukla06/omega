import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import * as inputSource from "./input-source.js";
import type { ScheduledTask } from "./scheduler.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath } from "./scheduler-store.js";

const START_TIME = 1_800_000_000_000;
const OPERATOR_PROMPT = "Describe the operator fixture.";
const AFTER_EXIT = "Input after exit.";

afterEach(() => {
  vi.restoreAllMocks();
});

async function* exitInput() {
  yield "/exit";
}

async function runLineChat(options: {
  tasks: readonly ScheduledTask[];
  stdin?: AsyncIterable<string>;
  onRequest?: () => void;
}) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-scheduled-fair-"));
  const requests: unknown[] = [];
  const output: string[] = [];
  const provider: ModelProvider = {
    id: "fixture-schedule",
    supports: ["text"],
    async generate(request) {
      requests.push(
        [...request.messages].reverse().find((message) => message.role === "user")?.content,
      );
      options.onRequest?.();
      return { content: "Fixture reply." };
    },
  };
  try {
    const file = resolveScheduledTaskStorePath(root);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(options.tasks));
    // Scheduled tasks under .omega fire only in a trusted folder.
    recordDirectoryTrustDecision({
      workspaceRoot: root,
      decision: "trusted",
      sessionId: "scheduler-fixture",
      env: { ...process.env, ...{ OMEGA_HOME: path.join(root, "home") } },
    });
    const code = await chatCommand(["--model", provider.id, "--no-tui", "--no-society-auto"], {
      workspace: root,
      provider,
      env: { OMEGA_HOME: path.join(root, "home") },
      color: false,
      isTty: false,
      stdin: options.stdin ?? exitInput(),
      stdout: {
        write: (chunk) => {
          output.push(String(chunk));
          return true;
        },
      },
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
    });
    expect(code).toBe(0);
    return { requests, output: output.join(""), tasks: new FileScheduledTaskStore(file).load() };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function oneShot(prompt: string, at: number): ScheduledTask {
  return {
    id: "fixture-once",
    prompt,
    trigger: { kind: "once", at },
    createdAt: START_TIME,
    status: "pending",
    fireCount: 0,
  };
}

it("gives buffered operator input and exit a turn between recurring scheduled submissions", async () => {
  let clock = START_TIME;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const scheduled = ["Describe recurring fixture A.", "Describe recurring fixture B."];
  const tasks: ScheduledTask[] = scheduled.map((prompt, index) => ({
    id: `fixture-recurring-${index}`,
    prompt,
    status: "recurring",
    createdAt: START_TIME,
    fireCount: 0,
    trigger: { kind: "every", intervalMs: 1_000, nextAt: START_TIME },
  }));
  const lineSource = inputSource.lineSource;
  // Seed the composer queue through the same seam used by readline. This queue is separate from physical reads.
  vi.spyOn(inputSource, "lineSource").mockImplementation((...args) => {
    const queue = args[2]?.bufferedLineQueue;
    for (const line of [OPERATOR_PROMPT, "/exit", AFTER_EXIT]) queue?.enqueue(line);
    return lineSource(...args);
  });
  let turns = 0;
  const run = await runLineChat({
    tasks,
    onRequest: () => {
      // Each of the first six model turns outlasts a recurrence. Then freeze time so the regression terminates.
      if (++turns <= 6) clock += 2_000;
    },
  });
  expect(run.requests.slice(0, 2)).toContain(OPERATOR_PROMPT);
  expect(run.requests).toEqual([scheduled[0], OPERATOR_PROMPT, scheduled[1]]);
  expect(run.output).toMatch(/ended \(3 turns\)/);
}, 30_000);

it("sanitizes the firing banner; the model gets the prompt through the shared user-message sanitizer", async () => {
  const prompt = "fixture \u001b[2K text";
  const run = await runLineChat({ tasks: [oneShot(prompt, 1)] });
  expect(run.output).not.toContain(prompt);
  expect(run.output).toContain("scheduled task firing: fixture  text");
  // The runtime boundary removes the control byte and keeps the rest; the banner's escaping never reaches the model.
  expect(run.requests).toEqual(["fixture [2K text"]);
}, 30_000);

it("preserves a one-shot that becomes due at the operator quit boundary", async () => {
  let clock = START_TIME;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const task = oneShot("Describe the one-shot fixture.", START_TIME + 1_000);
  async function* input() {
    clock += 2_000;
    yield "  QuIt  ";
    yield AFTER_EXIT;
  }
  const run = await runLineChat({ tasks: [task], stdin: input() });
  expect(run.tasks).toEqual([task]);
  expect(run.requests).toEqual([]);
  expect(run.output).not.toContain("scheduled task firing:");
}, 30_000);
