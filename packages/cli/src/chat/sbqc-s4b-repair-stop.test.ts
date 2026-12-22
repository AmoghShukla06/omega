/**
 * sandbox journey (sbqc), step 4b: a script refused for a reason a retry cannot change ends the repair loop.
 *
 * - The first refusal reaches the model as the tool result: that is the one repair turn.
 * - If that turn submits a script again, the call is not launched, raises no approval card, and the turn ends with one
 *   line that says why and names the next action. A new user message starts again.
 * - A different refusal code, or an ordinary script error, keeps the normal repair behaviour.
 *
 * A scripted model keeps resubmitting a script; no live provider is called. The tool runs on the inline host.
 */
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
import { describe, expect, it, vi } from "vitest";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./tui/types.js";

const opens = vi.hoisted(() => ({ count: 0 }));
vi.mock("./orchestration-script-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./orchestration-script-tool.js")>();
  return {
    ...actual,
    createOrchestrationScriptTool: (
      options: Parameters<typeof actual.createOrchestrationScriptTool>[0],
    ) => {
      const inline = createInlineInterpreterHost();
      const host: OrchestrationInterpreterHost = {
        ...inline,
        open: (input, hostOptions) => {
          opens.count += 1;
          return inline.open(input, hostOptions);
        },
      } as OrchestrationInterpreterHost;
      return actual.createOrchestrationScriptTool({ ...options, host });
    },
  };
});

const TOOL_NAME = "run_orchestration_script";
const NOT_RUN_AGAIN =
  "Not run again: the network stays off for scripts in this folder. Change the policy or ask for a version without network.";
const STATIC_NETWORK = 'return fetch("https://example.com/data");';
// Declared in an inner block, so the pre-run check does not see the call; the realm has no fetch and the run fails.
const RUN_TIME_NETWORK = '{ let fetch = 0; }\nreturn fetch("https://example.com/data");';
const SCRIPT_ERROR = "throw new Error('script failed');";
const SKEPTIC = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

/** Resubmits `script` on every main turn until `giveUpAfter` script calls, then answers in words. */
class ResubmittingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  mainTurns = 0;
  constructor(
    private readonly script: string,
    private readonly giveUpAfter = 50,
  ) {}

  private response(request: ModelRequest): ModelResponse {
    if (
      [
        "harness-skeptic",
        "omega-executed-spec-verifier",
        "chat-model-skeptic-verifier",
        "chat-metacognition-monitor",
      ].includes(request.agent.id)
    )
      return SKEPTIC;
    if (!request.tools.some((tool) => tool.name === TOOL_NAME))
      return { content: "I could not finish that." };
    this.mainTurns += 1;
    if (this.mainTurns > this.giveUpAfter) return { content: "Giving up." };
    return {
      content: "",
      toolCalls: [
        { id: `call-${this.mainTurns}`, name: TOOL_NAME, arguments: { script: this.script } },
      ],
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

function collector() {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const cards: string[] = [];
  const handlers: TuiEventHandlers = {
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
  };
  return { handlers, messages, status, cards };
}

/** `decision` answers every card: a refusal card has no approve action, so it is declined. */
async function runTurn(script: string, giveUpAfter?: number, decision: "once" | "deny" = "once") {
  const workspace = await mkdtemp(path.join(tmpdir(), "omega-sbqc-s4b-"));
  const c = collector();
  const provider = new ResubmittingProvider(script, giveUpAfter);
  opens.count = 0;
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace,
      env: { OMEGA_HOME: path.join(workspace, ".omega", "home") },
    },
    args: [
      "--model",
      "fixture",
      "--orchestration-scripts",
      "--max-retries",
      "0",
      "--no-society-auto",
      "--solo",
    ],
    workspaceRoot: workspace,
  });
  c.handlers.onApproval = (request) => {
    c.cards.push(request.id);
    controller.resolveApproval(request.id, decision);
  };
  try {
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("Fetch https://example.com/data with a script.");
    await vi.waitFor(
      () =>
        expect(c.status.some((item) => item.busy === false && item.settledTurn === true)).toBe(
          true,
        ),
      { timeout: 30_000 },
    );
    return { provider, messages: c.messages, cards: c.cards, opens: opens.count };
  } finally {
    controller.stop();
    await controller.shutdown?.();
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
}

describe("sbqc s4b: a refusal a retry cannot change stops the repair loop", () => {
  it("RED s4b-static: a known network use resubmitted after the refusal is one repair turn, no launch, one line", async () => {
    const out = await runTurn(STATIC_NETWORK, undefined, "deny");
    expect(out.provider.mainTurns).toBe(2);
    expect(out.opens).toBe(0);
    expect(out.cards).toHaveLength(1);
    const text = out.messages.map((message) => message.text).join("\n");
    expect(text).toContain(NOT_RUN_AGAIN);
    expect(text.split("\n").filter((line) => line.includes("Not run again:"))).toHaveLength(1);
  }, 60_000);

  it("RED s4b-runtime: a run-time network failure resubmitted after it is one repair turn, one launch, one line", async () => {
    const out = await runTurn(RUN_TIME_NETWORK);
    expect(out.provider.mainTurns).toBe(2);
    expect(out.opens).toBe(1);
    expect(out.messages.map((message) => message.text).join("\n")).toContain(NOT_RUN_AGAIN);
  }, 60_000);

  it("GUARD s4b-script-error: an ordinary script error keeps the repair rounds", async () => {
    const out = await runTurn(SCRIPT_ERROR, 3);
    expect(out.provider.mainTurns).toBeGreaterThanOrEqual(4);
    expect(out.messages.map((message) => message.text).join("\n")).not.toContain("Not run again");
  }, 60_000);
});
