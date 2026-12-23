/** `omega chat --continue <word>` with and without a prompt beside it: which session opens, what is sent, and the exit code. */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

async function* lines(...typed: readonly string[]): AsyncIterable<string> {
  yield* typed;
}

/** Answers "ok" and keeps the input of each turn. */
class CapturingProvider implements ModelProvider {
  readonly id = "fixture-capture";
  readonly supports = ["text"] as const;
  readonly inputs: string[] = [];
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
    const last = request.messages.filter((message) => message.role === "user").at(-1);
    this.inputs.push(typeof last?.content === "string" ? last.content : "");
    return { content: "ok" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: this.answer(request) };
  }
}

interface Row {
  readonly args: readonly string[];
  readonly exit: number;
  readonly session?: string;
  readonly sent?: string;
  readonly says?: string;
  readonly stdin?: AsyncIterable<string>;
  readonly tty?: boolean;
  readonly name?: string;
}

describe("omega chat --continue with a title and a prompt", () => {
  const provider = new CapturingProvider();
  const priorHome = process.env.OMEGA_HOME;
  let root = "";
  let workspace = "";
  const saved = (): string => path.join(root, "saved");

  const launch = async (
    args: readonly string[],
    stdin: AsyncIterable<string>,
    stdinIsTty = false,
  ) => {
    let text = "";
    const stdout = {
      write: (value: string) => {
        text += value;
        return true;
      },
    };
    const code = await chatCommand(["--model", "fixture-capture", ...args], {
      stdout,
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      stdin,
      stdinIsTty,
    });
    return { code, text };
  };

  // Every launch in one process makes the next one slower, so the sessions are saved once and copied for each row.
  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), "omega-continue-title-"));
    workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    process.env.OMEGA_HOME = path.join(root, "home");
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "fixture-trusted",
      env: process.env,
    });
    for (const [id, title] of [
      ["s-parser", "Parser fix"],
      ["s-docs1", "docs one"],
      ["s-docs2", "docs two"],
      ["s-last", undefined],
    ] as const) {
      await launch(
        ["--session", id],
        lines(`hello from ${id}`, ...(title !== undefined ? [`/title ${title}`] : []), "/exit"),
      );
    }
    cpSync(workspace, saved(), { recursive: true, preserveTimestamps: true });
  }, 60_000);
  beforeEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    cpSync(saved(), workspace, { recursive: true, preserveTimestamps: true });
    provider.inputs.length = 0;
  });
  afterAll(() => {
    if (priorHome === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = priorHome;
    rmSync(root, { recursive: true, force: true });
  });

  // `exit`, `session` and `sent` are what the published 1.9.0 does with each form, except where the row says "new".
  it.each<Row>([
    {
      args: ["--continue", "parser fix", "do it"],
      exit: 0,
      session: "s-parser",
      sent: "do it",
      says: 'Reopening session s-parser: "parser fix" matches its title "Parser fix".',
    },
    {
      args: ["--continue", "PARSER", "do it"],
      exit: 0,
      session: "s-parser",
      sent: "do it",
      says: 'Reopening session s-parser: "PARSER" matches its title "Parser fix".',
    },
    { args: ["do it", "--continue", "parser fix"], exit: 0, session: "s-parser", sent: "do it" },
    {
      args: ["--continue", "parser fix", "--max-retries", "1", "do", "it"],
      exit: 0,
      session: "s-parser",
      sent: "do it",
    },
    {
      args: ["--continue", "parser fix", "-p", "do it"],
      exit: 0,
      session: "s-parser",
      sent: "do it",
    },
    {
      args: ["--continue", "parser fix", "--", "do it"],
      exit: 0,
      session: "s-parser",
      sent: "do it",
    },
    {
      args: ["--session", "s-docs1", "--continue", "parser fix", "do it"],
      exit: 0,
      session: "s-docs1",
      sent: "do it",
    },
    { args: ["--session", "s-docs1", "--continue", "parser fix"], exit: 0, session: "s-docs1" },
    {
      args: ["--continue", "docs", "do it"],
      exit: 1,
      says: "it matches the titles of 2 saved sessions. No turn ran.",
    },
    {
      args: ["--continue", "zzz", "do it"],
      exit: 1,
      says: "no saved session in this project has that title. No turn ran.",
    },
    { args: ["--continue", "fix", "the", "bug"], exit: 0, session: "s-parser", sent: "the bug" },
    {
      args: ["--continue", "repair", "the", "bug"],
      exit: 1,
      says: 'omega chat --continue -- "repair the bug"',
    },
    { args: ["--continue", "parser fix", ""], exit: 2 },
    { args: ["--continue", ""], exit: 0, session: "s-last" },
    { args: ["--continue", "", "do it"], exit: 0, session: "s-last", sent: "do it" },
    {
      args: ["--continue", "--", "repair the bug"],
      exit: 0,
      session: "s-last",
      sent: "repair the bug",
    }, // the command the refusal prints; new
    {
      args: ["--continue", "parser fix"],
      name: "piped text",
      exit: 0,
      session: "s-parser",
      sent: "msg",
      stdin: lines("msg"),
    },
    {
      args: ["--continue", "repair the bug"],
      name: "piped text",
      exit: 1,
      says: 'Send it as a prompt: omega chat --continue -- "repair the bug"',
      stdin: lines("msg"),
    },
    {
      args: ["--continue", "repair the bug"],
      name: "empty pipe",
      exit: 1,
      says: "without a terminal a prompt needs `--` before it. No turn ran.",
      stdin: lines(),
    },
    {
      args: ["--continue", "repair the bug"],
      name: "blank lines",
      exit: 1,
      stdin: lines("", "  "),
    },
    {
      args: ["--continue", "repair the bug"],
      name: "open silent pipe",
      exit: 1,
      stdin: {
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<string>>(() => undefined),
        }),
      },
    },
    {
      args: ["--continue", "s-docs1"],
      name: "a session id",
      exit: 1,
      says: "Reopen the session: omega chat --session s-docs1",
    },
    {
      args: ["--continue", "s-docs1", "do it"],
      name: "a session id",
      exit: 1,
      says: "it is the id of a saved session, not a title. No turn ran.",
    },
    {
      args: ["--continue", "chat-0b7f3c52-6f0e-4c1c-9d0a-2f6f0f3b9a11"],
      name: "the id of a session that is gone",
      exit: 1,
      says: "no saved session in this project has that id or title",
    },
    {
      args: ["--continue", "-5 fix"],
      exit: 1,
      says: 'Send it as a prompt: omega chat --continue -- "-5 fix"',
    },
    {
      args: ["--continue", "-5 fix", "do it"],
      exit: 1,
      says: 'omega chat --continue -- "-5 fix do it"',
    },
    { args: ["--continue", "--", "-5 fix"], exit: 0, session: "s-last", sent: "-5 fix" },
    // At a terminal.
    {
      args: ["--continue", "parser fix", "do it"],
      tty: true,
      exit: 0,
      session: "s-parser",
      sent: "do it",
    },
    { args: ["--continue", "zzz", "do it"], tty: true, exit: 1 },
    {
      args: ["--continue", "s-docs1"],
      tty: true,
      exit: 1,
      says: "Reopen the session: omega chat --session s-docs1",
    },
    { args: ["--continue", "-5 fix"], tty: true, exit: 1 },
    // new: 1.9.0 exits 1 here,
    {
      args: ["--continue", "repair the bug"],
      tty: true,
      exit: 0,
      session: "s-last",
      sent: "repair the bug",
    },
    {
      args: ["--continue", "-p", "repair the bug"],
      exit: 0,
      session: "s-last",
      sent: "repair the bug",
    },
    // drops the word after the second --continue here,
    { args: ["--continue", "--continue", "parser fix"], exit: 0, session: "s-parser" },
    {
      args: ["--continue", "parser fix", "--continue", "do it"],
      exit: 0,
      session: "s-parser",
      sent: "do it",
    },
    // and answers in a new session here.
    { args: ["--continue=parser fix", "do it"], exit: 0, session: "s-parser", sent: "do it" },
    {
      args: ["--continue=zzz", "do it"],
      exit: 1,
      says: 'no saved session titled "zzz" in this project.',
    },
  ])(
    "$args $name",
    async ({ args, exit, session, sent, says, stdin, tty = false }) => {
      const result = await launch(args, stdin ?? lines("/exit"), tty);
      expect(result.code, result.text).toBe(exit);
      expect(provider.inputs).toEqual(sent === undefined ? [] : [sent]);
      if (session !== undefined) expect(result.text).toContain(`resumed session ${session}`);
      else expect(result.text).not.toContain("resumed session");
      if (says !== undefined) expect(result.text).toContain(says);
    },
    60_000,
  );

  it("runs no turn when a saved session cannot be read and no title matches", async () => {
    const records = path.join(workspace, ".omega", "chat-sessions.v2", "records");
    const file = readdirSync(records)
      .map((name) => path.join(records, name))
      .find((name) => readFileSync(name, "utf8").includes("Parser fix"))!;
    writeFileSync(file, readFileSync(file, "utf8").slice(0, 200), "utf8");
    const lost = await launch(["--continue", "parser fix"], lines("/exit"));
    expect(lost.text).toContain(
      "1 saved session could not be read, so it may be a session title or a prompt. No turn ran.",
    );
    expect(lost.code).toBe(1);
    // A title that can be read still reopens its session.
    expect((await launch(["--continue", "docs one"], lines("/exit"))).text).toContain(
      "session s-docs1",
    );
    expect(provider.inputs).toEqual([]);
  }, 60_000);
});
