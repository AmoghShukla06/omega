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
