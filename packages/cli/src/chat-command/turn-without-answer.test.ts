/**
 * A turn whose model keeps calling tools in place of its answer, through the real chat command: what chat prints, what
 * `/cost` counts, and how many model calls the turn may make.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

vi.setConfig({ testTimeout: 60_000 });

const scratch = mkdtempSync(path.join(tmpdir(), "omega-no-answer-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const USAGE = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };

/** Reads a file on every call, whatever it is told. `limit` ends a run that nothing else stops. */
class ToolLoopProvider implements ModelProvider {
  readonly id = "fixture-tool-loop";
  readonly supports = ["text"] as const;
  calls = 0;
  constructor(
    private readonly pathFor: (call: number) => string,
    private readonly limit = 40,
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!JSON.stringify(request.messages).includes("look around"))
      return { content: "VERDICT: CORRECT" };
    this.calls += 1;
    if (this.calls > this.limit) return { content: "ran away", usage: { ...USAGE } };
    return {
      content: "",
      toolCalls: [
        {
          id: `call-${this.calls}`,
          name: "file_read",
          arguments: { path: this.pathFor(this.calls) },
        },
      ],
      usage: { ...USAGE },
    };
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

async function chat(
  args: string[],
  provider: ModelProvider,
  options: {
    stdin?: string[];
    stdinIsTty?: boolean;
    env?: Record<string, string>;
    onTurnStart?: (turn: number, stop: () => void) => void;
  } = {},
): Promise<string> {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  for (let i = 0; i <= 60; i += 1) writeFileSync(path.join(workspace, `f${i}.txt`), `text ${i}\n`);
  const chunks: string[] = [];
  await chatCommand(["--yolo", "--trust-directory", "trusted", ...args], {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    isTty: false,
    color: false,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_NO_UPDATE_CHECK: "1",
      ...options.env,
    },
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    provider,
    ...(options.stdin !== undefined ? { stdin: lines(options.stdin) } : {}),
    ...(options.onTurnStart !== undefined ? { onTurnStart: options.onTurnStart } : {}),
    ...(options.stdinIsTty !== undefined ? { stdinIsTty: options.stdinIsTty } : {}),
  });
  return chunks.join("");
}

const everyFile = (call: number): string => `f${call}.txt`;

describe("a turn that used every round and gave no answer", () => {
  it("names --max-turns in a one-shot", async () => {
    const text = await chat(["--max-turns", "2", "look around"], new ToolLoopProvider(everyFile));
    expect(text).toContain(
      "✗ The message failed: the turn used all 2 rounds that --max-turns allows, and the model called another tool instead of answering",
    );
    expect(text).toContain("Fix: Raise --max-turns to give it more.");
    expect(text).not.toContain("required final-response turn");
  });

  it("names it in line mode, counts the tokens, and offers a script no /retry", async () => {
    const provider = new ToolLoopProvider(everyFile);
    const text = await chat(["--max-turns", "2"], provider, {
      stdin: ["look around", "/cost --json"],
    });
    expect(text).toContain("Turn failed: the turn used all 2 rounds that --max-turns allows");
    expect(text).toContain("Raise --max-turns to give it more.");
    expect(text).not.toContain("Details withheld");
    expect(text).not.toContain("/retry");
    expect(text).toMatch(/resume: omega chat --continue \(or --session chat-/u);
    expect(text).toContain(
      `"inputTokens":${100 * provider.calls},"outputTokens":${10 * provider.calls},"priced":false,"unpricedTurns":1`,
    );
  });

  it("still offers /retry to a person at the prompt", async () => {
    const text = await chat(["--max-turns", "2"], new ToolLoopProvider(everyFile), {
      stdin: ["look around"],
      stdinIsTty: true,
    });
    expect(text).toContain("Turn failed: the turn used all 2 rounds");
    expect(text).toContain("/retry --json");
  });

  it("counts the tokens of a turn that was stopped", async () => {
    let stop = (): void => undefined;
    const provider = new ToolLoopProvider((call) => {
      if (call === 3) stop();
      return `f${call}.txt`;
    });
    const text = await chat([], provider, {
      stdin: ["look around", "/cost --json"],
      onTurnStart: (_turn, abort) => (stop = abort),
    });
    expect(provider.calls).toBe(3);
    expect(text).toContain('"inputTokens":200,"outputTokens":20');
  });
});
