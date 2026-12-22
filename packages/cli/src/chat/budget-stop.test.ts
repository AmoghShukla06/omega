import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_HARD_BUDGET_EXIT_CODE } from "./hard-budget.js";

const usage = { inputTokens: 40_000, outputTokens: 2_000, totalTokens: 42_000 };
const readFirst: ModelResponse = {
  content: "Reading the notes. ",
  toolCalls: [{ id: "read-1", name: "file_read", arguments: { path: "notes.txt" } }],
  usage,
};
// A finish with no check after the write: the run withdraws it and sends the model back.
const uncheckedWrite: readonly ModelResponse[] = [
  {
    content: "Writing the file. ",
    toolCalls: [{ id: "write-1", name: "file_write", arguments: { path: "a.txt", content: "hi" } }],
    usage,
  },
  { content: "The file is written and checked.", usage },
];

describe("a chat --max-budget-usd stopped", () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-budget-stop-"));
    writeFileSync(path.join(workspace, "notes.txt"), "one\ntwo\n");
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  /** One reply answers a chat fed on stdin; more answer one prompt argument, in that order. */
  async function run(
    replies: readonly ModelResponse[],
    flags: readonly string[] = ["--json"],
    budgetUsd = "0.01",
  ) {
    let calls = 0;
    const provider: ModelProvider = {
      id: "gpt-4o",
      supports: ["text"],
      async generate() {
        calls += 1;
        return replies[calls - 1]!;
      },
    };
    let stdout = "";
    let stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    const sessionStore = new InMemoryDurableRunStore();
    const code = await chatCommand(
      [
        ...["--model", "gpt-4o", "--lean", "--no-learning", "--max-budget-usd", budgetUsd],
        ...["--trust-directory", "trusted", ...flags],
        ...(replies.length > 1 ? ["--yolo", "write a.txt and check it"] : []),
      ],
      {
        workspace,
        isTty: false,
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        stdout: {
          write(value) {
            stdout += value;
            return true;
          },
        },
        stdin: (async function* () {
          yield "summarize the notes\n";
          yield "and again\n";
        })(),
      },
    );
    expect(code).toBe(CHAT_HARD_BUDGET_EXIT_CODE);
    expect(calls).toBe(replies.length);
    const lines = (text: string) =>
      text
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line));
    return { records: lines(stdout), errors: lines(stderr), sessions: await sessionStore.list() };
  }

  it("records the turn the cap cut off, saves it, and names how to go on", async () => {
    const { records, sessions } = await run([readFirst]);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      turn: 1,
      input: "summarize the notes",
      runId: expect.stringMatching(/./),
      traceId: expect.stringMatching(/./),
      toolCalls: [{ id: "read-1", name: "file_read" }],
      toolResults: [{ id: "read-1", name: "file_read", ok: true }],
      error: expect.stringContaining("--max-budget-usd"),
      stopReason: "budget_limit",
    });
    expect(records[1]).toMatchObject({
      ok: false,
      code: "OMEGA_CHAT_BUDGET_EXCEEDED",
      turn: 1,
      stopReason: "budget_limit",
      sessionId: expect.stringMatching(/./),
    });
    expect(records[1].resume).toContain(`omega chat --session ${records[1].sessionId}`);
    expect(JSON.stringify(sessions)).toContain("summarize the notes");
  });

  it("keeps one record for a turn that finished, and says after which turn it stopped", async () => {
    const { records } = await run([{ content: "two lines", usage }]);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ turn: 1, content: "two lines" });
    expect(records[1]).toMatchObject({ code: "OMEGA_CHAT_BUDGET_EXCEEDED", turn: 1 });
  });

  it.each([
    {
      cut: "right after the withdrawn text",
      more: [],
      budgetUsd: "0.13",
      content: "Writing the file. ",
    },
    {
      cut: "one call later",
      more: [{ ...readFirst, content: "Checking the file. " }],
      budgetUsd: "0.25",
      content: "Writing the file. Checking the file. ",
    },
  ])("leaves withdrawn text out of the record and the session, cut $cut", async (scene) => {
    const script = [...uncheckedWrite, ...scene.more];
    const { records, sessions } = await run(script, ["--json"], scene.budgetUsd);
    expect(records[0].events).toContainEqual(
      expect.objectContaining({ kind: "model.stream.retracted" }),
    );
    expect(records[0]).toMatchObject({
      content: scene.content,
      toolCalls: [{ id: "write-1" }, ...scene.more.map(() => ({ id: "read-1" }))],
      stopReason: "budget_limit",
    });
    expect(JSON.stringify(sessions)).toContain("write a.txt and check it");
    expect(JSON.stringify(sessions)).toContain(JSON.stringify(scene.content));
    expect(JSON.stringify(sessions)).not.toContain("written and checked");
  });

  it("leaves withdrawn text out of the session a line-mode chat saves", async () => {
    const { sessions } = await run(uncheckedWrite, [], "0.13");
    expect(JSON.stringify(sessions)).toContain("write a.txt and check it");
    expect(JSON.stringify(sessions)).toContain('"Writing the file. "');
    expect(JSON.stringify(sessions)).not.toContain("written and checked");
  });

  it("leaves withdrawn text out of the end of the event stream", async () => {
    const { records } = await run(uncheckedWrite, ["--json", "--events"], "0.13");
    expect(records).toContainEqual(expect.objectContaining({ type: "model.retracted" }));
    expect(records.at(-1)).toMatchObject({
      type: "run.finished",
      stop_reason: "budget_limit",
      output: "Writing the file. ",
    });
  });

  it("ends the event stream of a turn that finished over the cap", async () => {
    const { records, errors } = await run(
      [{ content: "two lines", usage }],
      ["--json", "--events"],
    );
    expect(records.slice(-2)).toMatchObject([
      { type: "turn.completed", usage: { inputTokens: 40_000 } },
      {
        type: "run.finished",
        status: "completed",
        stop_reason: "budget_limit",
        output: "two lines",
      },
    ]);
    expect(errors.at(-1)).toMatchObject({ code: "OMEGA_CHAT_BUDGET_EXCEEDED", turn: 1 });
  });

  it("ends the event stream of a turn the cap cut off", async () => {
    const { records } = await run([readFirst], ["--json", "--events"]);
    expect(records.at(-1)).toMatchObject({
      type: "run.finished",
      status: "failed",
      stop_reason: "budget_limit",
      error: expect.stringContaining("--max-budget-usd"),
    });
  });
});
