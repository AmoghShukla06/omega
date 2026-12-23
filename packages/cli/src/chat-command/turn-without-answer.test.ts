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
import { createRepeatedCallStop, repeatedCallStopLine } from "../chat/repeated-call-stop.js";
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
      `"cost":{"protocol":"omega-chat-cost/v0","inputTokens":${100 * provider.calls},"outputTokens":${10 * provider.calls},"priced":false`,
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
    // The call under way when the turn was stopped still answered, with its tokens: it was billed too.
    expect(text).toContain(
      '"cost":{"protocol":"omega-chat-cost/v0","inputTokens":300,"outputTokens":30,"priced":false',
    );
  });
});

describe("a model that repeats one call without end", () => {
  const sameFile = (): string => "f1.txt";
  const REPEATED =
    "the model made the same file_read call 15 times with the same result, and called a tool again instead of answering";

  it("is stopped in line mode, with no --max-turns", async () => {
    const provider = new ToolLoopProvider(sameFile);
    const text = await chat(["--lean"], provider, { stdin: ["look around", "/cost --json"] });
    // Fifteen rounds, the answer Omega asks for, and core's one retry of it.
    expect(provider.calls).toBe(17);
    expect(text.replace(/\s+/gu, " ")).toContain(`Turn failed: ${REPEATED}.`);
    expect(text).not.toContain("--max-turns");
    expect(text).toContain(`"inputTokens":${100 * provider.calls}`);
  });

  it("is stopped in a one-shot", async () => {
    const provider = new ToolLoopProvider(sameFile);
    const text = await chat(["look around"], provider);
    expect(provider.calls).toBe(17);
    expect(text).toContain(`The message failed: ${REPEATED}`);
  });

  it("answers when it heeds the request to stop", async () => {
    const provider = new ToolLoopProvider(sameFile, 15);
    const text = await chat(["look around"], provider);
    expect(provider.calls).toBe(16);
    expect(text).toContain(
      "stopped the tools: the model made the same file_read call 15 times with the same result",
    );
    expect(text).toContain("ran away");
    expect(text).not.toContain("The message failed");
  });

  it("leaves alone different calls, and a guard that is off or advisory", async () => {
    const calls = async (
      pathFor: (call: number) => string,
      env: Record<string, string> = {},
    ): Promise<number> => {
      const provider = new ToolLoopProvider(pathFor, 24);
      await chat(["--lean", "look around"], provider, { env });
      return provider.calls;
    };
    expect(await calls(everyFile)).toBe(25);
    expect(await calls(sameFile, { OMEGA_TOOL_REPETITION_GUARD: "off" })).toBe(25);
    expect(await calls(sameFile, { OMEGA_TOOL_REPETITION_GUARD: "advisory" })).toBe(25);
  });

  it("counts only while nothing new happens: a check rerun after each edit is no loop, two calls in turn are", () => {
    const run = (
      guard: ReturnType<typeof createRepeatedCallStop>,
      name: string,
      args: { [key: string]: string },
    ) =>
      guard.record({ id: "1", name, arguments: args }, { id: "1", name, ok: true, content: "ok" });
    const working = createRepeatedCallStop({});
    for (let i = 0; i < 40; i += 1) {
      run(working, "file_write", { path: "a.ts", content: `v${i}` });
      expect(run(working, "shell", { command: "npx tsc --noEmit" })).toBeUndefined();
    }
    expect(working.stopped).toBeUndefined();
    const looping = createRepeatedCallStop({});
    let calls = 0;
    while (looping.stopped === undefined && calls < 100) {
      run(looping, "shell", { command: calls % 2 === 0 ? "git status" : "git diff" });
      calls += 1;
    }
    expect(calls).toBeLessThan(60);
  });

  it("prints a tool name the model made up without its control characters", () => {
    const guard = createRepeatedCallStop({});
    const call = { id: "1", name: "x\u001b]0;title\u0007y", arguments: {} };
    for (let i = 0; i < 15; i += 1)
      guard.record(call, {
        id: "1",
        name: call.name,
        ok: false,
        content: null,
        error: "no such tool",
      });
    expect(guard.stopped?.times).toBe(15);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
    expect(repeatedCallStopLine(guard.stopped!)).not.toMatch(/[\u0000-\u001f\u007f]/u);
  });
});
