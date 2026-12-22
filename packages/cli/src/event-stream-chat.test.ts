import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent, type ToolCall } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "./chat-command.js";

// Script the model only: the real runtime dispatches the tool and feeds its result back.
function scripted(call?: ToolCall, onFollowup?: () => Promise<void>, betweenChunks?: () => Promise<void>): ModelProvider {
  return {
    id: "fixture", supports: ["text"],
    async generate() { return { content: "hello" }; },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      if (call && !request.messages.some(message => message.role === "tool" && message.toolCallId === call.id)) {
        yield { kind: "model.stream.tool_call", toolCall: call };
        yield { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } };
        return;
      }
      if (call && onFollowup) await onFollowup();
      if (betweenChunks) {
        yield { kind: "model.stream.delta", content: "hello " };
        await betweenChunks();
        yield { kind: "model.stream.delta", content: "world" };
        yield { kind: "model.stream.completed", response: { content: "hello world" } };
        return;
      }
      yield { kind: "model.stream.delta", content: "hello" };
      yield { kind: "model.stream.completed", response: { content: "hello" } };
    }
  };
}

function checkpoint() {
  let signal!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { signal = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  return { reached, release, pause: () => { signal(); return resume; } };
}

function records(bytes: string) {
  expect(bytes.endsWith("\n"), "stdout must have complete JSON lines").toBe(true);
  return bytes.slice(0, -1).split("\n").map(line => JSON.parse(line));
}

describe("omega chat --json event stream", () => {
  let workspace: string, stdout: string;
  beforeAll(() => { installNetworkGuard(); });
  beforeEach(() => {
    stdout = "";
    workspace = mkdtempSync(path.join(tmpdir(), "omega-chat-events-"));
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  function invoke(provider: ModelProvider, events: boolean, confirm?: () => Promise<boolean>) {
    return chatCommand(["--json", "--session", "fixture", "--model", "fixture", "--no-learning", ...(events ? ["--events"] : [])], {
      workspace, isTty: false, provider, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      stdout: { write(value) { stdout += value; return true; } },
      stdin: (async function* () { yield "hi\n"; })(), ...(confirm ? { confirm } : {})
    });
  }

  it("publishes the tool result before the model resumes, with its content masked", async () => {
    const secret = "sk-synthetic-chat-output-probe-00000000";
    writeFileSync(path.join(workspace, "note.txt"), `public note: ${secret}`);
    const call = { id: "note-call", name: "file_read", arguments: { path: "note.txt" } };
    const followup = checkpoint(), between = checkpoint();
    const run = invoke(scripted(call, followup.pause, between.pause), true);
    // Check stdout while the producer is blocked. Report a premature end directly,
    // rather than treating an unreached checkpoint as an empty JSONL snapshot.
    try {
      expect(await Promise.race([followup.reached, run]), "chat ended before tool follow-up").toBeUndefined();
      expect(records(stdout).map(record => record.type)).toEqual([
        "run.started", "model.completed", "tool.started", "tool.finished"
      ]);
      followup.release();
      expect(await Promise.race([between.reached, run]), "chat ended before second chunk").toBeUndefined();
      expect(records(stdout).at(-1)).toMatchObject({ type: "model.delta", text: "hello " });
    } finally {
      followup.release();
      between.release();
      await run;
    }
    expect(await run).toBe(0);
    const all = records(stdout);
    expect(all.map(record => record.type)).toEqual([
      "run.started", "model.completed", "tool.started", "tool.finished", "model.delta", "model.delta", "model.completed", "turn.completed", "run.finished"
    ]);
    for (const record of all) {
      expect(record.protocol).toBe("omega-events/v1");
      expect(new Date(record.at).toISOString()).toBe(record.at);
    }
    expect(all[2]).toMatchObject({ name: call.name, call_id: call.id, input: call.arguments });
    expect(all[3]).toMatchObject({ name: call.name, call_id: call.id, ok: true });
    expect(all[3].duration_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(all[3].output)).toMatch(/public note: .*redacted/i);
    expect(stdout).not.toContain(secret);
    expect(all[4]).toMatchObject({ text: "hello " });
    expect(all[5]).toMatchObject({ text: "world" });
    expect(all.at(-1)).toMatchObject({ status: expect.any(String), output: "hello world" });
  });

  it("emits approval.pending before asking and approval.decided after the decision", async () => {
    const secret = "sk-synthetic-input-example-00000000";
    const call = { id: "write-call", name: "file_write", arguments: { path: "approved.txt", content: `public write: ${secret}` } };
    let atPrompt = "";
    expect(await invoke(scripted(call), true, async () => { atPrompt = stdout; return true; })).toBe(0);
    const approvals = (bytes: string) => records(bytes).map(record => record.type).filter(type => type.startsWith("approval."));
    expect(approvals(atPrompt)).toEqual(["approval.pending"]);
    expect(stdout).not.toContain(secret);
    expect(records(stdout).find(r => r.type === "tool.started").input.content).toMatch(/public write: .*redacted/i);
    expect(approvals(stdout)).toEqual(["approval.pending", "approval.decided"]);
  });

  describe("the verify reminder of a one-shot prompt", () => {
    const ANSWER = "The key is in the protected file, which I may not read.";
    /** One shell call, the answer, then what a model says to a reminder. */
    function answering(command: string): ModelProvider {
      const replies = [ANSWER, "No code changed, so there is nothing to test."];
      let asked = false;
      return { id: "fixture", supports: ["text"], async generate() { return { content: "" }; },
        async *stream(): AsyncIterable<ModelStreamEvent> {
          if (!asked) {
            asked = true;
            const call = { id: "shell-call", name: "shell", arguments: { command } };
            yield { kind: "model.stream.tool_call", toolCall: call };
            yield { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } };
            return;
          }
          const content = replies.shift() ?? "";
          yield { kind: "model.stream.delta", content };
          yield { kind: "model.stream.completed", response: { content } };
        } };
    }
    async function oneShot(command: string) {
      expect(await chatCommand(["--json", "--events", "--model", "fixture", "--no-learning", "--trust-directory", "trusted", "--dangerously-allow-all-tools", "Where is the key?"], {
        workspace, isTty: false, provider: answering(command), memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
        stdout: { write(value) { stdout += value; return true; } }, confirm: async () => true
      })).toBe(0);
      return records(stdout);
    }

    it("keeps the answer when the sandbox refused the only command", async () => {
      writeFileSync(path.join(workspace, ".env"), "A=1\n");
      const all = await oneShot("wc -c .env");
      expect(all.find(record => record.type === "tool.finished")).toMatchObject({ name: "shell", ok: false, error: expect.stringContaining("protected path") });
      expect(all.map(record => record.type)).not.toContain("model.retracted");
      expect(all.at(-1)).toMatchObject({ type: "run.finished", output: ANSWER });
    });

    it("says why it takes an answer back when a command ran and failed", async () => {
      const all = await oneShot("echo x > made.txt; false");
      expect(all.find(record => record.type === "model.retracted")).toMatchObject({ reason: "verify_before_finish" });
    });
  });

  it("preserves the seeded --json turn byte for byte without --events", async () => {
    expect(await invoke(scripted(), false)).toBe(0);
    // Keep ordering, whitespace, and the final newline; normalize only the generated UUIDs.
    const stable = stdout.replace(/("(?:runId":"run_|traceId":"trace_))[0-9a-f-]{36}(?=")/g, "$1<uuid>");
    expect(stable).toBe(JSON.stringify({
      turn: 1, input: "hi", events: [
        { kind: "model.stream.started", metadata: { providerId: "fixture" } },
        { kind: "model.stream.delta", content: { type: "text", length: 5 } },
        { kind: "model.stream.completed", response: { content: { type: "text", length: 5 }, hasToolCalls: false, hasHandoff: false, learningSignals: 0, hasRaw: false } }
      ], content: "hello", runId: "run_<uuid>", traceId: "trace_<uuid>", toolCalls: [], toolResults: [],
      workflow: { protocol: "omega-chat-workflow-turn-receipt/v0", routeMode: "auto", source: "auto",
        classifier: { route: "direct", reason: "0 organism signals below threshold 2; keep the turn direct", signalCount: 0, signals: [] },
        routeControl: false, execution: { modelTurn: true, taskTree: { expected: false, toolCalled: false } } }
    }) + "\n");
  });
});
