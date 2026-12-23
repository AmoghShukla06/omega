import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

const kept = "The bug is in line 10. ";
const withdrawn = "The file is written and checked.";
const cutShort = "Reading it again";
// The first reply's write runs. The second says it is done without a check, so the run withdraws it.
const replies: readonly ModelResponse[] = [
  {
    content: kept,
    toolCalls: [{ id: "write-1", name: "file_write", arguments: { path: "a.txt", content: "hi" } }],
  },
  { content: withdrawn },
];

describe.each([
  { mode: "--json", flags: ["--json"] },
  { mode: "line mode", flags: [] },
])("a chat turn that withdrew one reply and did not finish, in $mode", ({ flags }) => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-withdrawn-text-"));
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function run(third: (interrupt: () => void) => AsyncIterable<ModelStreamEvent>) {
    let calls = 0;
    let interrupt = (): void => undefined;
    const provider: ModelProvider = {
      id: "fixture-withdrawn-text",
      supports: ["text"],
      async generate() {
        throw new Error("the chat should stream");
      },
      async *stream() {
        calls += 1;
        const reply = replies[calls - 1];
        if (reply === undefined) {
          yield* third(() => interrupt());
          return;
        }
        yield { kind: "model.stream.delta", content: reply.content };
        yield { kind: "model.stream.completed", response: reply };
      },
    };
    let stdout = "";
    const sessionStore = new InMemoryDurableRunStore();
    await chatCommand(
      [
        ...["--model", provider.id, "--lean", "--no-learning", "--max-retries", "0"],
        ...["--trust-directory", "trusted", "--yolo", ...flags, "write a.txt and check it"],
      ],
      {
        workspace,
        isTty: false,
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        onTurnStart: (_turn, abort) => {
          interrupt = abort;
        },
        stdout: {
          write(value) {
            stdout += value;
            return true;
          },
        },
        stdin: (async function* () {})(),
      },
    );
    expect(calls).toBe(3);
    const records = stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    return { records, session: JSON.stringify(await sessionStore.list()) };
  }

  it("saves the earlier reply when the next call fails", async () => {
    // biome-ignore lint/correctness/useYield: the call fails before its first event.
    const { session } = await run(async function* () {
      throw Object.assign(new Error("400 the request was refused"), { status: 400 });
    });
    expect(session).toContain(`"partialText":${JSON.stringify(kept)}`);
    expect(session).not.toContain(withdrawn);
  });

  it("records and saves the earlier reply when the next call is interrupted", async () => {
    const { records, session } = await run(async function* (interrupt) {
      yield { kind: "model.stream.delta", content: cutShort };
      interrupt();
      yield { kind: "model.stream.delta", content: " too late" };
    });
    if (flags.length > 0) {
      expect(records[0]).toMatchObject({ interrupted: true, content: `${kept}${cutShort}` });
    }
    expect(session).toContain(`${kept}${cutShort}`);
    expect(session).not.toContain(withdrawn);
  });
});
