// Offline Harbor path: real full profile, provider, retry wrapper and file tools. Only fetch is scripted.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider, createRetryingModelProvider, withRefusedRetry, withVendorToolChoiceNoneRecovery,
  type RunOutput
} from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile } from "./profiles.js";

const model = "claude-opus-5-5";
const finalText = "Both files were written.";
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Shape = "thinking only" | "empty text" | "partial text" | "partial arguments" | "large tool call";
type Block = { type: "text"; text: string } | { type: "thinking" } | { type: "tool_use"; id: string; inputJson: string };
type Stop = "max_tokens" | "tool_use" | "end_turn";
const file = (id: string, path: string, content: string): Block => ({ type: "tool_use", id, inputJson: JSON.stringify({ path, content }) });
const largeContent = "synthetic line\n".repeat(8_192);
function cut(shape: Shape): Block {
  switch (shape) {
    case "thinking only": return { type: "thinking" };
    case "empty text": return { type: "text", text: "" };
    case "partial text": return { type: "text", text: "I will now write the second" };
    case "partial arguments": return { type: "tool_use", id: "cut", inputJson: '{"path":"cut.txt","content":"unclosed' };
    case "large tool call": return file("cut", "next.txt", largeContent);
  }
}

// max_tokens is a complete SSE *message*, even when the input_json_delta stops mid-string.
function streamReply(id: string, block: Block, stop: Stop): Response {
  const start = block.type === "tool_use" ? { type: block.type, name: "file_write", id: block.id, input: {} }
    : block.type === "thinking" ? { type: block.type, thinking: "" } : { type: block.type, text: "" };
  const deltas = block.type === "tool_use" ? [{ type: "input_json_delta", partial_json: block.inputJson }]
    : block.type === "thinking" ? [{ type: "thinking_delta", thinking: "Considering the next file." }, { type: "signature_delta", signature: "fixture" }]
    : block.text ? [{ type: "text_delta", text: block.text }] : [];
  const events = [
    { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: start },
    ...deltas.map((delta) => ({ type: "content_block_delta", index: 0, delta })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: stop === "max_tokens" ? 32_000 : 40 } },
    { type: "message_stop" }
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

async function run(shape: Shape, repeated = false, fixedSequence = false) {
  const parent = resolve(".omega/output-cap-recovery");
  mkdirSync(parent, { recursive: true });
  const workdir = mkdtempSync(join(parent, "work-"));
  roots.push(workdir);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network request"); }));
  const main: string[] = [];
  let calls = 0;
  let ordinary = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: { name: string }[]; tool_choice?: { type: string }; messages: unknown };
    const id = `msg_${++calls}`;
    if (calls > 32) throw new Error("Run exceeded the fixture's physical request bound");
    // Verifier/optimizer calls are not agent turns and must never advance the script.
    if (!body.tools?.some((tool) => tool.name === "file_write")) {
      const text = JSON.stringify(body.messages).includes("ADVERSARIAL VERIFIER") ? "VERDICT: CORRECT" : "ok";
      return body.stream ? streamReply(id, { type: "text", text }, "end_turn") : Response.json({
        id, type: "message", model, role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 20, output_tokens: 4 }
      });
    }
    if (!body.stream) throw new Error("Expected the main Harbor request to stream");
    if (body.tool_choice?.type === "none") {
      main.push("finalization");
      // The same fixed sequence also covers a provider that sends the requested write anyway.
      if (!fixedSequence) return streamReply(id, { type: "text", text: "" }, "max_tokens");
    } else main.push("ordinary");
    ordinary += 1;
    if (ordinary === 1) return streamReply(id, file("first", "first.txt", "first"), "tool_use");
    if (ordinary === 2 || repeated) return streamReply(id, cut(shape), "max_tokens");
    if (ordinary === 3) return streamReply(id, file("next", "next.txt", shape === "large tool call" ? largeContent : "second"), "tool_use");
    return streamReply(id, { type: "text", text: finalText }, "end_turn");
  };
  const direct = new AnthropicMessagesProvider({ id: `anthropic:${model}`, model, authMode: "apiKey", token: () => "fixture", thinkingEffort: "high", fetch: fetchImpl });
  const provider = createRetryingModelProvider(withVendorToolChoiceNoneRecovery("anthropic", direct), withRefusedRetry({ totalRetryBudgetMs: 600_000, jitter: "full" }));
  const agent = createHarnessAgent({ profile: { ...fullProfile(), verifyGate: "off" }, provider, sandboxKind: "local" }); // the verify gate is on by default; these cases are about output-cap recovery
  const result = await agent.runTask({ taskId: "output-cap", workdir, goal: "Write first.txt and next.txt.", ...(repeated ? { maxTurns: 4 } : {}) });
  const outcome = { status: result.status, errorMessage: result.error ?? null, turns: result.turns, main };
  return { result, outcome, workdir };
}

it.each([
  ["H1", "thinking only"], ["H1", "empty text"], ["H1", "partial text"], ["H2", "partial arguments"], ["H3", "large tool call"]
] as const)("%s: recover from max_tokens (%s) on an ordinary tool-enabled turn", async (_, shape) => {
  const { result, outcome, workdir } = await run(shape);
  expect(outcome).toEqual({ status: "completed", errorMessage: null, turns: 4, main: Array(4).fill("ordinary") });
  expect(result.output).toBe(finalText);
  expect(readFileSync(join(workdir, "first.txt"), "utf8")).toBe("first");
  expect(readFileSync(join(workdir, "next.txt"), "utf8")).toBe(shape === "large tool call" ? largeContent : "second");
  const transcript = result.transcriptRef as RunOutput;
  if (shape === "partial arguments" || shape === "large tool call") {
    expect(transcript.toolResults).toContainEqual(expect.objectContaining({
      id: "cut", ok: false, metadata: expect.objectContaining({ runtimeNotRun: "output_limit_stop" })
    }));
    expect(existsSync(join(workdir, "cut.txt"))).toBe(false);
  } else {
    expect(transcript.messages).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({ outputTruncated: true }) }));
    expect(transcript.messages.some((message) => message.role === "assistant" && message.content === "" && !message.toolCalls?.length)).toBe(false);
  }
});

it("a complete third-turn write after thinking-only truncation is executed, not denied as finalization", async () => {
  const { outcome, workdir } = await run("thinking only", false, true);
  expect(outcome).toEqual({ status: "completed", errorMessage: null, turns: 4, main: Array(4).fill("ordinary") });
  expect(readFileSync(join(workdir, "next.txt"), "utf8")).toBe("second");
});

it("repeated max_tokens consumes the four ordinary turns and ends budget_exhausted", async () => {
  const { outcome } = await run("thinking only", true);
  expect(outcome.status, JSON.stringify(outcome)).toBe("budget_exhausted");
  expect(outcome.main.filter((turn) => turn === "ordinary")).toHaveLength(4);
  // The runtime may spend its existing single extra no-tool turn to request the final answer.
  expect(outcome.main.length).toBeLessThanOrEqual(5);
});
