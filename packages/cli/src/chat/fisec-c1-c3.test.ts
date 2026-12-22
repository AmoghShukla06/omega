import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestChatConfirmation } from "./approval-gate.js";
import { createSetupSlashCommand } from "./setup-surface.js";
import { createChatBufferedLineQueueController, lineSource } from "./input-source.js";
import { createChatInputCoordinator, withControlPrompt } from "./terminal-io.js";
import type { ChatCommandIo } from "./types.js";

const planConfirm = vi.hoisted(() => ({
  confirmStep: undefined as undefined | ((request: unknown, planJson: boolean) => Promise<string>),
  promptIo: undefined as unknown,
}));
vi.mock("./plan-surface.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plan-surface.js")>();
  return {
    ...actual,
    createPlanSlashCommand: (input: {
      confirmStep: (request: unknown, planJson: boolean) => Promise<string>;
    }) => {
      planConfirm.confirmStep = input.confirmStep;
      return actual.createPlanSlashCommand(input as never);
    },
  };
});
import {
  createChatSlashComposition,
  type ChatSlashCompositionInput,
} from "./slash-command-composition.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function terminal(options: { readonly raw?: boolean; readonly tty?: boolean }) {
  const stream = Object.assign(new PassThrough(), {
    isTTY: options.tty ?? true,
    isRaw: options.raw ?? false,
  });
  const attach = vi.spyOn(stream, "on");
  vi.spyOn(process, "stdin", "get").mockReturnValue(stream as unknown as typeof process.stdin);
  return { stream, attach };
}

function lines(values: readonly string[]): AsyncIterable<string> {
  return (async function* () {
    for (const value of values) yield value;
  })();
}

function setupCommand(io: ChatCommandIo, withPrompt?: ChatCommandIo["withControlPrompt"]) {
  return createSetupSlashCommand<unknown>({
    io,
    ...(withPrompt !== undefined ? { withControlPrompt: withPrompt as never } : {}),
    json: false,
    cfgArgs: [],
    workspaceRoot: "/workspace",
    projectId: "test-project",
    config: {},
    provider: {
      id: "fixture-provider",
      supports: ["text"],
      async generate() {
        throw new Error("no model call");
      },
    } as never,
    getModel: () => "echo",
    maxRetries: 2,
    isPlain: () => false,
    learningEnabled: true,
    preactionDeny: false,
    tokenBudget: undefined,
    costBudgetUsd: undefined,
    hasMcpServers: false,
    mcpNotes: [],
    mcpToolCount: 0,
    sandboxReadFile: async () => {
      throw new Error("denied");
    },
  });
}

describe("C1: the per-prompt fallback opens no second reader on an owned stream", () => {
  it("/setup under a raw TUI stdin does not take the fallback branch", async () => {
    const { attach } = terminal({ raw: true });
    const out: string[] = [];
    const command = setupCommand({
      stdout: {
        write: (value: string) => {
          out.push(value);
          return true;
        },
      },
    });
    await command.run("/setup wizard", undefined as never);
    expect(attach).not.toHaveBeenCalled();
  });

  it("the fallback refuses a raw stdin without running the prompt", async () => {
    const { attach } = terminal({ raw: true });
    const run = vi.fn(async () => "ran");
    await expect(
      withControlPrompt({}, { allowLineSourceFallback: true }, run),
    ).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
  });

  it("/setup inside line chat reads through the session coordinator, not a new stdin reader", async () => {
    const { attach } = terminal({ raw: false });
    const io: ChatCommandIo = { stdin: lines(["unused"]) };
    const coordinator = createChatInputCoordinator(io);
    const reader = vi.fn(async (_options: unknown, run: (session: never) => Promise<unknown>) =>
      run(undefined as never),
    );
    const command = setupCommand({ stdout: { write: () => true } }, reader as never);
    await command.run("/setup wizard", undefined as never);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(attach).not.toHaveBeenCalled();
    coordinator.close();
  });

  it("a prompt with an injected control reader does not open the line source", async () => {
    const { attach } = terminal({ raw: false });
    const readControlLine = vi.fn(async () => "answer");
    await expect(
      withControlPrompt({ readControlLine }, { allowLineSourceFallback: true }, (session) =>
        session.readLine(() => {}),
      ),
    ).resolves.toBe("answer");
    expect(attach).not.toHaveBeenCalled();
  });
});

describe("C2: typeahead is not the answer", () => {
  it("a line queued before the prompt does not approve", async () => {
    const queue = createChatBufferedLineQueueController(["once"]);
    const io: ChatCommandIo = { stdin: lines([]), stdinIsTty: true, stdout: { write: () => true } };
    const coordinator = createChatInputCoordinator(io);
    coordinator.setActiveIterator(
      lineSource(io, undefined, {
        bufferedLineQueue: queue,
        deferBufferedLines: true,
      })[Symbol.asyncIterator](),
      queue.dequeue,
    );
    const approved = await requestChatConfirmation({ ...io, ...coordinator.promptIo }, true, {
      command: "rm -rf build",
      risk: "high",
    } as never);
    expect(approved).toBe(false);
    expect(queue.size()).toBe(1);
  });

  it("a line queued before a setup prompt is not its answer", async () => {
    const queue = createChatBufferedLineQueueController(["1"]);
    const answered = await withControlPrompt(
      { stdin: lines([]) },
      { allowLineSourceFallback: true },
      (session) => session.readLine(() => {}),
    );
    expect(answered).toBeUndefined();
    expect(queue.size()).toBe(1);
  });
});

describe("C3: only a person approves, and no answer denies", () => {
  const request = { command: "rm -rf build", risk: "high" } as never;

  it("approval gate: the injected stream approves", async () => {
    const io: ChatCommandIo = { stdin: lines(["once"]), stdout: { write: () => true } };
    await expect(requestChatConfirmation(io, true, request)).resolves.toBe(true);
  });

  it("approval gate: piped non-TTY process stdin is no answer", async () => {
    const { stream } = terminal({ tty: false });
    stream.end("once\n");
    const io: ChatCommandIo = { stdin: stream as never, stdout: { write: () => true } };
    await expect(requestChatConfirmation(io, true, request)).resolves.toBe(false);
  });

  it("approval gate: EOF, a throwing reader and a cancel deny", async () => {
    const out = { write: () => true };
    await expect(
      requestChatConfirmation({ stdin: lines([]), stdout: out }, true, request),
    ).resolves.toBe(false);
    await expect(
      requestChatConfirmation(
        {
          stdin: (async function* (): AsyncGenerator<string> {
            throw new Error("closed");
          })(),
          stdout: out,
        },
        true,
        request,
      ),
    ).resolves.toBe(false);
    const controller = new AbortController();
    controller.abort();
    await expect(
      requestChatConfirmation({ stdin: lines(["once"]), stdout: out }, true, {
        ...(request as object),
        signal: controller.signal,
      } as never),
    ).resolves.toBe(false);
  });

  it("setup: piped stdin and EOF change nothing", async () => {
    const { stream } = terminal({ tty: false });
    stream.end("1\n");
    const out: string[] = [];
    const piped = setupCommand({
      stdin: stream as never,
      stdout: {
        write: (value: string) => {
          out.push(value);
          return true;
        },
      },
    });
    await piped.run("/setup wizard", undefined as never);
    expect(out.join("")).not.toMatch(/applied|saved/i);
    const eof = setupCommand({
      stdin: lines([]),
      stdout: {
        write: (value: string) => {
          out.push(value);
          return true;
        },
      },
    });
    await expect(eof.run("/setup wizard", undefined as never)).resolves.toBeUndefined();
  });

  it("/plan confirmStep: EOF, a pipe and an abort skip the step, an injected a approves", async () => {
    const { stream } = terminal({ tty: false });
    stream.end("a\n");
    const confirmWith = async (promptIo: ChatCommandIo, signal?: AbortSignal): Promise<unknown> => {
      planConfirm.confirmStep = undefined;
      const stub: unknown = new Proxy(
        function () {
          /* stub */
        },
        { get: (_t, key) => (typeof key === "symbol" ? () => "" : stub), apply: () => stub },
      );
      const base = new Proxy(
        {
          io: { stdout: { write: () => true }, env: { NO_COLOR: "1" } },
          workspaceRoot: "/tmp/omega-fisec-none",
          projectId: "p",
          sessionId: "s",
          promptIo,
          json: false,
          isTty: true,
          usingReadline: true,
          args: [],
          cfgArgs: [],
          getSignal: () => signal,
        } as Record<string, unknown>,
        { get: (target, key) => (key in target ? target[key as string] : stub) },
      );
      try {
        createChatSlashComposition(base as unknown as ChatSlashCompositionInput);
      } catch {
        /* only the plan wiring matters */
      }
      expect(planConfirm.confirmStep).toBeDefined();
      return planConfirm.confirmStep!({ command: "ls", risk: "low", title: "one" }, false);
    };
    const out = { write: () => true };
    await expect(confirmWith({ stdin: lines([]), stdout: out })).resolves.toBe("skipped");
    await expect(confirmWith({ stdin: stream as never, stdout: out })).resolves.toBe("skipped");
    await expect(confirmWith({ stdin: lines(["a"]), stdout: out })).resolves.toBe("approved");
    const controller = new AbortController();
    controller.abort();
    await expect(
      confirmWith({ stdin: lines(["a"]), stdout: out }, controller.signal),
    ).resolves.toBe("aborted");
  });
});
