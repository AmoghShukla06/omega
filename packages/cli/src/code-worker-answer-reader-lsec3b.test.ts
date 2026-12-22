import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setImmediate as nextCheckPhase, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ModelProvider, RuntimeContext, ToolApprovalRequest } from "@omega/core";
import { expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { codeWorkerAnswerReader } from "./code-worker-answer-reader.js";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import { createCodeWorkerForgedToolApprover } from "./code-worker-forged-tool-approval.js";
import { codeWorkerRepl } from "./code-worker-repl-command.js";

it("discards answers before a blocked card write completes, even below the high-water mark", async () => {
  const stdin = new PassThrough();
  let flushCard: (() => void) | undefined;
  const stdout = new Writable({
    write(chunk, _encoding, done) {
      if (String(chunk) === "Card") flushCard = done;
      else done();
    }
  });
  const reader = codeWorkerAnswerReader(stdin);
  try {
    const answer = reader.read(stdout, () => { stdout.write("Card"); }, 500);
    expect(flushCard).toBeDefined();
    expect(stdout.writableNeedDrain).toBe(false);
    stdin.write("early\r");
    flushCard!();
    await delay(10);
    stdin.write("fresh\r");
    await expect(answer).resolves.toEqual({ line: "fresh", ending: "answer" });
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
});

it("aborts a ticket waiting on a blocked card write and admits a fresh ticket", async () => {
  const stdin = new PassThrough();
  let flushCard: (() => void) | undefined;
  const stdout = new Writable({
    write(chunk, _encoding, done) {
      if (String(chunk) === "Card") flushCard = done;
      else done();
    }
  });
  const reader = codeWorkerAnswerReader(stdin);
  const controller = new AbortController();
  try {
    const answer = reader.read(stdout, () => { stdout.write("Card"); }, 500, controller.signal);
    stdin.write("early\r");
    controller.abort();
    await expect(answer).resolves.toEqual({ line: "", ending: "interrupt" });
    flushCard!();
    const fresh = reader.read(stdout, () => {}, 500);
    stdin.write("fresh\r");
    await expect(fresh).resolves.toEqual({ line: "fresh", ending: "answer" });
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
});

/** One card on a pair of streams: what it printed, and its answer once `send` has run. */
async function askCard(send: (stdin: PassThrough) => Promise<void>, before?: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let printed = "";
  stdout.on("data", (chunk: Buffer) => { printed += chunk.toString(); });
  const reader = codeWorkerAnswerReader(stdin);
  try {
    if (before !== undefined) stdin.write(before);
    await delay(10);
    const answer = reader.read(stdout, () => {}, 9_000, undefined, "card");
    await delay(200);
    await send(stdin);
    return { ...(await answer), printed };
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
}
const typeSlowly = async (stdin: PassThrough, ...keys: string[]): Promise<void> => {
  for (const key of keys) {
    stdin.write(key);
    await delay(200);
  }
};
it("a line with anything typed before the card took answers is not an answer, and the card says so", async () => {
  const got = await askCard((stdin) => typeSlowly(stdin, "o\r", "d\r"), "g");
  expect(got).toMatchObject({ line: "d", ending: "answer" });
  expect(got.printed).toContain("A line begun before this question was ready is not taken as an answer.");
});
it("a whole line sent before the card does not spoil the first answer after it", async () => {
  expect(await askCard((stdin) => typeSlowly(stdin, "o\r"), "go\r")).toMatchObject({ line: "o" });
});
it("a line begun at a card that closed is not the next card's answer; Ctrl-D leaves no line behind", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdout.resume();
  const reader = codeWorkerAnswerReader(stdin);
  const ask = async (timeoutMs: number, ...keys: string[]) => {
    const answer = reader.read(stdout, () => {}, timeoutMs, undefined, "card");
    await delay(200);
    await typeSlowly(stdin, ...keys);
    return answer;
  };
  try {
    expect(await ask(300, "o")).toMatchObject({ ending: "timeout" });
    expect(await ask(9_000, "o\r", "\x04")).toMatchObject({ line: "", ending: "eof" });
    stdin.write("\x04");
    expect(await ask(9_000, "d\r")).toMatchObject({ line: "d", ending: "answer" });
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
});
it("a line sent while the card settles is not an answer, and the card says so", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const reader = codeWorkerAnswerReader(stdin);
  try {
    const answer = reader.read(stdout, () => setImmediate(() => stdin.write("o\r")), 9_000, undefined, "card");
    await delay(300);
    expect(String(stdout.read())).toContain("A line sent before this question was ready is not taken as an answer.");
    stdin.write("d\r");
    expect(await answer).toEqual({ line: "d", ending: "answer" });
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
});
it("nothing between paste marks is an answer, nor what was typed before the paste on its line", async () => {
  const got = await askCard((stdin) => typeSlowly(stdin, "o", "\x1b[200~\r", "o\r", "o\r\x1b[20", "1~", "d\r"));
  expect(got).toMatchObject({ line: "d", ending: "answer" });
  expect(got.printed).toContain("Pasted text is not taken as an answer.");
});
it("a paste that never ends holds the card for five seconds, and the line it left is not an answer", async () => {
  const got = await askCard(async (stdin) => {
    await typeSlowly(stdin, "\x1b[200~o\r", "o\r");
    await delay(5_300);
    await typeSlowly(stdin, "o\r", "d\r");
  });
  expect(got).toMatchObject({ line: "d", ending: "answer" });
  expect(got.printed).toContain("The end of the paste has not arrived.");
}, 15_000);
it("Ctrl-C stops a card in the middle of a paste", async () => {
  expect(await askCard((stdin) => typeSlowly(stdin, "\x1b[200~text\r", "\x03"))).toMatchObject({ ending: "interrupt" });
});
it("submits an independent LF Enter after the split-CRLF window", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const reader = codeWorkerAnswerReader(stdin);
  try {
    const first = reader.read(stdout, () => {}, 500);
    stdin.write("first\r");
    await expect(first).resolves.toEqual({ line: "first", ending: "answer" });
    const second = reader.read(stdout, () => {}, 250);
    await delay(75);
    stdin.write("\n");
    await expect(second).resolves.toEqual({ line: "", ending: "answer" });
  } finally {
    reader.close();
    stdin.destroy();
    stdout.destroy();
  }
});

const context: RuntimeContext = {
  runId: "fixture", traceId: "fixture", sessionId: "fixture",
  agent: { id: "fixture", name: "Fixture", instructions: "Complete the task.", model: "scripted" }
};
function approvalRequest(toolName: string): ToolApprovalRequest {
  return {
    id: `approval-${toolName}`, toolName, callId: `call-${toolName}`, arguments: {}, reason: "Review a fixture call.",
    annotations: { metadata: { forged: true, codeSha256: "0".repeat(64) } }
  };
}

it("refuses an aborted queued card without displaying it or interrupting the live card", async () => {
  const { stdin, stdout, screen, cleanup } = await workerTerminalFixture();
  const terminal = { stdin, stdout, answerTimeoutMs: 500 };
  const controller = new AbortController();
  const live = createCodeWorkerForgedToolApprover({ policy: "ask", terminal });
  const queued = createCodeWorkerForgedToolApprover({ policy: "ask", terminal, signal: controller.signal });
  try {
    const first = live.approveTool(approvalRequest("live_fixture"), context);
    await expect.poll(screen).toContain("Choice: ");
    const second = queued.approveTool(approvalRequest("queued_fixture"), context);
    controller.abort();
    await expect(Promise.race([second, delay(75, "still queued")])).resolves.toMatchObject({
      approved: false, metadata: { ending: "interrupt" }
    });
    expect(screen()).not.toContain("queued_fixture");
    await delay(200); // A card takes an answer once the terminal has been quiet.
    stdin.write("o\r");
    await expect(first).resolves.toMatchObject({ approved: true });
  } finally {
    await cleanup();
  }
});

it("opens a fresh REPL composer after aborting a turn with a displayed approval card", async () => {
  const { stdin, stdout, screen, run, args, root, cleanup } = await workerTerminalFixture();
  const controller = new AbortController();
  try {
    const repl = codeWorkerRepl(args, { cwd: root, stdin, stdout }, {
      ...unusedSubcommands,
      async continueCommand(_args, io) {
        await expect(run(controller.signal)).rejects.toThrow(/abort/i);
        io.stdout.write(JSON.stringify({ content: "Turn canceled." }));
        return 0;
      }
    });
    await expect.poll(screen).toContain("omega> ");
    stdin.write("Run the fixture\r");
    await expect.poll(screen).toContain("Choice: ");
    controller.abort();
    await expect.poll(screen).toContain("Turn canceled.\n\nomega> ");
    stdin.write("/exit\r");
    await expect(repl).resolves.toBe(0);
  } finally {
    controller.abort();
    await cleanup();
  }
});

it.each(["--json", "--jsonl"])("keeps governed REPL echo and approval cards off %s stdout", async (format) => {
  const { stdin, stdout, screen, run, args, root, cleanup } = await workerTerminalFixture();
  let refusal: string | undefined;
  let turnFinished = false;
  // If a card leaks into the protocol, deny it so the test can inspect the output.
  let denialSent = false;
  stdout.on("data", (chunk) => {
    if (!denialSent && String(chunk).includes("Choice: ")) {
      denialSent = true;
      setImmediate(() => stdin.write("d\r"));
    }
  });
  try {
    const repl = codeWorkerRepl([...args, format], { cwd: root, stdin, stdout }, {
      ...unusedSubcommands,
      async continueCommand(_args, io) {
        const result = await run();
        refusal = result.output.toolResults.find((tool) => tool.name === "forge_tool")?.error;
        io.stdout.write(JSON.stringify({ content: "Fixture completed." }));
        turnFinished = true;
        return 0;
      }
    });
    expect(stdin.isRaw).toBe(true);
    await nextComposer();
    stdin.write("Run the fixture\r");
    await expect.poll(() => turnFinished).toBe(true);
    await nextComposer();
    stdin.write("/exit\r");
    await expect(repl).resolves.toBe(0);
    expect(screen()).not.toContain("Choice: ");
    if (format === "--json") {
      expect(JSON.parse(screen())).toMatchObject({ stoppedReason: "operator_exit", turns: [{ content: "Fixture completed." }] });
    } else {
      expect(screen().trim().split("\n").map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({ protocol: "omega-code-worker-repl-turn/v0", content: "Fixture completed." })
      ]);
    }
    expect(refusal).toMatch(/^Refused: no terminal is attached to ask/);
  } finally {
    await cleanup();
  }
});

async function nextComposer(): Promise<void> {
  // The reader leaves two check phases unowned to discard terminal typeahead.
  await nextCheckPhase();
  await nextCheckPhase();
  await nextCheckPhase();
}

const unused = async () => { throw new Error("Unexpected REPL subcommand"); };
const unusedSubcommands = { statusCommand: unused, briefCommand: unused, evalCommand: unused, proofCommand: unused };

async function workerTerminalFixture() {
  const omegaDir = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(omegaDir, { recursive: true });
  const root = await mkdtemp(join(omegaDir, "worker-reader-lsec3b-"));
  // The worker builds its forge and approver only in a trusted directory.
  const env = { OMEGA_OFFLINE: "1", OMEGA_HOME: join(root, "home") };
  recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "worker-reader-lsec3b-fixture", env: { ...process.env, ...env } });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) { this.isRaw = mode; }
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: true });
  let screen = "";
  stdout.on("data", (chunk) => { screen += String(chunk); });
  const args = ["--forge-governed", "--forged-tool-store", join(root, "forged-tools.json"), "--no-memory", "--no-adversarial-verify"];
  return {
    args, root, stdin, stdout, screen: () => screen,
    run: (signal?: AbortSignal) => {
      let turn = 0;
      const provider: ModelProvider = {
        id: "scripted",
        supports: ["text"],
        async generate() {
          return turn++ === 0 ? { content: "", toolCalls: [
            { id: "fixture-call", name: "forge_tool", arguments: { capability: "add two to a number", reason: "fixture" } }
          ] } : { content: "Fixture completed." };
        }
      };
      return runCodeWorkerChatRuntime({
        args,
        task: "Run the fixture.",
        sandboxRoot: root,
        agent: context.agent,
        provider,
        env,
        ...(signal !== undefined ? { signal } : {})
      });
    },
    async cleanup() {
      stdin.destroy();
      stdout.destroy();
      await rm(root, { recursive: true, force: true });
    }
  };
}
