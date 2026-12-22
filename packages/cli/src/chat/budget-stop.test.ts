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

  async function run(reply: ModelResponse, flags: readonly string[] = []) {
    let calls = 0;
    const provider: ModelProvider = {
      id: "gpt-4o",
      supports: ["text"],
      async generate() {
        calls += 1;
        return reply;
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
        ...["--json", "--model", "gpt-4o", "--lean", "--no-learning", "--max-budget-usd", "0.01"],
        ...["--trust-directory", "trusted", ...flags],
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
    expect(calls).toBe(1);
    const lines = (text: string) =>
      text
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line));
    return { records: lines(stdout), errors: lines(stderr), sessions: await sessionStore.list() };
  }

  it("records the turn the cap cut off, saves it, and names how to go on", async () => {
    const { records, sessions } = await run(readFirst);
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
    const { records } = await run({ content: "two lines", usage });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ turn: 1, content: "two lines" });
    expect(records[1]).toMatchObject({ code: "OMEGA_CHAT_BUDGET_EXCEEDED", turn: 1 });
  });

  it("ends the event stream of a turn that finished over the cap", async () => {
    const { records, errors } = await run({ content: "two lines", usage }, ["--events"]);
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
    const { records } = await run(readFirst, ["--events"]);
    expect(records.at(-1)).toMatchObject({
      type: "run.finished",
      status: "failed",
      stop_reason: "budget_limit",
      error: expect.stringContaining("--max-budget-usd"),
    });
  });
});
