import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The completed turn's checkpoint throws: an error that escapes the turn after the model reply and before its record.
vi.mock("./chat/turn-checkpoint.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat/turn-checkpoint.js")>()),
  checkpointCompletedTurn: async () => { throw new Error("checkpoint refused by the test"); }
}));

const { chatCommand } = await import("./chat-command.js");

class OneLineProvider implements ModelProvider {
  readonly id = "fixture-escape";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    return { content: "done" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "done" };
    yield { kind: "model.stream.completed", response: { content: "done" } };
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

describe("chatCommand --json (no --events) when an error escapes a turn", () => {
  let workspace: string;
  beforeEach(() => { workspace = mkdtempSync(path.join(tmpdir(), "omega-chat-escaped-error-")); });
  afterEach(() => { rmSync(workspace, { recursive: true, force: true }); });

  it.each([
    ["a prompt argument", ["hello"], undefined],
    ["piped input", [], ["hello"]]
  ] as const)("writes the turn's failure record for %s before the error reaches the caller", async (_name, prompt, input) => {
    const out: string[] = [];
    const run = chatCommand(["--model", "fixture-escape", "--no-tui", "--no-learning", "--json", ...prompt], {
      provider: new OneLineProvider(),
      stdout: { write: (value: string) => { out.push(value); return true; } },
      ...(input !== undefined ? { stdin: lines(input) } : {}),
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore()
    });
    await expect(run).rejects.toThrow("checkpoint refused by the test");
    const records = out.join("").split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ turn: 1, input: "hello", error: "checkpoint refused by the test", stopReason: "failed", sessionId: expect.stringMatching(/^chat-/u) });
    expect(records[0]).toHaveProperty("recovery");
  }, 60_000);
});
