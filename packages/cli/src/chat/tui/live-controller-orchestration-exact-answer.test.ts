import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createInlineInterpreterHost } from "../orchestration-script-inline-host.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

// The production tool chooses the child-process host. This test keeps the real tool and controller
// path, but substitutes the test-only in-process host so no OS sandbox or provider is involved.
vi.mock("../orchestration-script-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../orchestration-script-tool.js")>();
  return {
    ...actual,
    createOrchestrationScriptTool: (options: Parameters<typeof actual.createOrchestrationScriptTool>[0]) =>
      actual.createOrchestrationScriptTool({ ...options, host: createInlineInterpreterHost() }),
  };
});

const QUESTION = "What is the sum of the first 20 primes? Use code.";
const ANSWER = "The sum of the first 20 primes is 639.";
const UNSUPPORTED_DRAFT = "The sum of the first 20 primes is 638.";
const TOOL_NAME = "run_orchestration_script";
const TOOL_CALL_ID = "orchestration-script-1";
const SUCCESS_SCRIPT = `
  const primes = [];
  for (let candidate = 2; primes.length < 20; candidate += 1) {
    if (primes.every((prime) => candidate % prime !== 0)) primes.push(candidate);
  }
  return { count: primes.length, sum: primes.reduce((sum, prime) => sum + prime, 0), last: primes[19] };
`;
const FAILED_SCRIPT = "throw new Error('script failed');";
const REFUSED_SCRIPT = "return process;";
const SKEPTIC = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

class OrchestrationAnswerProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly continuationRequests: ModelRequest[] = [];
  scriptResult: unknown;

  constructor(private readonly script: string) {}

  private response(request: ModelRequest): ModelResponse {
    const isContinuation = request.messages.some((message) => (
      typeof message.content === "string" && message.content.includes("[automatic continuation context]")
    ));
    if (isContinuation) this.continuationRequests.push(request);
    if (
      request.agent.id === "harness-skeptic" ||
      request.agent.id === "omega-executed-spec-verifier" ||
      request.agent.id === "chat-model-skeptic-verifier" ||
      request.agent.id === "chat-metacognition-monitor"
    ) return SKEPTIC;
    // Do not supply an executor result on the fallback continuation. The only evidence in each
    // scenario must come from the initial script call.
    if (isContinuation) return { content: UNSUPPORTED_DRAFT };
    const scriptMessage = request.messages.find((message) => (
      message.role === "tool" && message.toolCallId === TOOL_CALL_ID
    ));
    if (scriptMessage !== undefined) {
      try {
        this.scriptResult = typeof scriptMessage.content === "string"
          ? JSON.parse(scriptMessage.content) as unknown
          : scriptMessage.content;
      } catch {
        this.scriptResult = scriptMessage.content;
      }
      const { result } = (this.scriptResult ?? {}) as { result?: { sum?: number } };
      if (this.script === SUCCESS_SCRIPT && typeof result?.sum === "number") {
        return { content: `The sum of the first 20 primes is ${result.sum}.` };
      }
      return { content: UNSUPPORTED_DRAFT };
    }
    return {
      content: "",
      toolCalls: [{ id: TOOL_CALL_ID, name: TOOL_NAME, arguments: { script: this.script } }],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  return {
    handlers: {
      onMessage: (message) => messages.push(message),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next) => status.push(next),
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    },
    messages,
    status,
  };
}

function settled(status: readonly Partial<TuiStatus>[]): boolean {
  return status.some((item) => item.busy === false && item.settledTurn === true);
}

async function run(script: string, decision: "once" | "deny" = "once"): Promise<{
  messages: TuiMessage[];
  scriptResult: unknown;
  continuationRequests: readonly ModelRequest[];
}> {
  const workspace = await mkdtemp(path.join(tmpdir(), "omega-orchestration-exact-answer-"));
  const c = collector();
  const provider = new OrchestrationAnswerProvider(script);
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace,
      env: { OMEGA_HOME: path.join(workspace, ".omega", "home") },
    },
    args: ["--model", "fixture", "--orchestration-scripts", "--max-retries", "0", "--no-society-auto", "--solo"],
    workspaceRoot: workspace,
  });
  c.handlers.onApproval = (request) => controller.resolveApproval(request.id, decision);
  try {
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit(QUESTION);
    await vi.waitFor(() => expect(settled(c.status)).toBe(true), { timeout: 15_000 });
    return {
      messages: c.messages,
      scriptResult: provider.scriptResult,
      continuationRequests: provider.continuationRequests,
    };
  } finally {
    controller.stop();
    await controller.shutdown?.();
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
}

function expectExecutorContinuation(requests: readonly ModelRequest[]): void {
  expect(requests.length).toBeGreaterThanOrEqual(1);
  const first = requests[0]!;
  const toolNames = first.tools.map((tool) => tool.name);
  expect(first.toolChoice).toBe("required");
  expect(toolNames).toContain("terminal_exec");
  expect(toolNames.every((name) => name === "terminal_exec" || name === "shell")).toBe(true);
}

describe("live controller exact answers from orchestration scripts", () => {
  it("settles the answer after a successful zero-lane script without running deterministic evidence continuation", async () => {
    const { messages, scriptResult, continuationRequests } = await run(SUCCESS_SCRIPT);
    expect(scriptResult).toMatchObject({
      protocol: "omega-orchestration-script-run/v0",
      ok: true,
      status: "done",
      counts: { requested: 0, launched: 0, replayed: 0 },
      result: { count: 20, sum: 639, last: 71 },
    });
    expect(continuationRequests).toHaveLength(0);
    expect.soft(messages.find((message) => message.text.includes("TUI-TURN-001"))).toBeUndefined();
    expect.soft(messages.some((message) => message.text.includes("recomputing it once before finalization"))).toBe(false);
    expect(messages.find((message) => message.role === "assistant" && message.id.startsWith("a-final-"))?.text)
      .toBe(ANSWER);
  }, 30_000);

  it("withholds the answer when the script fails", async () => {
    const { messages, scriptResult, continuationRequests } = await run(FAILED_SCRIPT);
    expectExecutorContinuation(continuationRequests);
    expect(scriptResult).toMatchObject({
      protocol: "omega-orchestration-script-run/v0",
      ok: false,
      status: "failed",
      reason: "script_error",
    });
    const card = messages.find((message) => message.text.includes("TUI-TURN-001"))?.text ?? "";
    expect(card).toContain("withheld");
    expect(card).toContain("local-executor evidence");
    expect(messages.some((message) => message.role === "assistant" && message.id.startsWith("a-final-"))).toBe(false);
  }, 30_000);

  it("after a deny of the script card the answer stays withheld and the card says the script was declined", async () => {
    const { messages } = await run(SUCCESS_SCRIPT, "deny");
    const card = messages.find((message) => message.text.includes("TUI-TURN-001"))?.text ?? "";
    expect(card.split("\n")[0]).toBe("Message stopped: you declined the script, so it did not run and no computed answer was given.");
    expect(card).toMatch(/ask again/u);
    expect(card).not.toContain("withheld");
    expect(messages.some((message) => message.role === "assistant" && message.id.startsWith("a-final-"))).toBe(false);
  }, 30_000);

  it("withholds the answer when the script is refused before execution", async () => {
    const { messages, scriptResult, continuationRequests } = await run(REFUSED_SCRIPT);
    expectExecutorContinuation(continuationRequests);
    expect(scriptResult).toMatchObject({
      protocol: "omega-orchestration-script-run/v0",
      ok: false,
      status: "refused",
      reason: "script_refused",
    });
    const card = messages.find((message) => message.text.includes("TUI-TURN-001"))?.text ?? "";
    expect(card).toContain("withheld");
    expect(card).toContain("local-executor evidence");
    expect(messages.some((message) => message.role === "assistant" && message.id.startsWith("a-final-"))).toBe(false);
  }, 30_000);
});
