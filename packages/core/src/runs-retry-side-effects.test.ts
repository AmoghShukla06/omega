import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, Message, ModelProvider } from "./types.js";

// finding 1: a failed attempt must not be re-queued when a side-effecting tool (no
// `readOnly: true` annotation) ran in that attempt but its result is not covered by a turn
// checkpoint the attempt saved. Here the unsaved window comes from a `pause_turn` continuation:
// the assistant-only draft turn sets containsUncheckedDraft, so the later tool turn is never
// checkpointed, and a retryable 429 on the next model call would otherwise restart from input.

const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 2, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };

type Variant = {
  readonly label: string;
  /** Runtime `journal` option: false opts out of the tool journal entirely. */
  readonly journal: false | undefined;
  /** Re-issue the tool call with different arguments (and id) on each attempt. */
  readonly varyArguments: boolean;
};

const variants: readonly Variant[] = [
  { label: "runtime journal: false", journal: false, varyArguments: false },
  { label: "default journal, varied re-issue", journal: undefined, varyArguments: true }
];

function hasPausedDraft(messages: readonly Message[]): boolean {
  return messages.some((message) => message.role === "assistant" && message.metadata !== undefined &&
    Object.hasOwn(message.metadata, "omegaPausedTurn"));
}

function scriptedModel(toolName: string, varyArguments: boolean) {
  const answers: string[] = [];
  let toolRequests = 0;
  let failedOnce = false;
  const generate = vi.fn<ModelProvider["generate"]>(async (request) => {
    // Turn 1: a provider pause_turn continuation (assistant-only draft, no tool call).
    if (!hasPausedDraft(request.messages)) {
      return { content: "", metadata: { omegaPausedTurn: [] } };
    }
    // Turn 2: the tool call.
    if (!request.messages.some((message) => message.role === "tool")) {
      toolRequests += 1;
      const n = varyArguments ? toolRequests : 1;
      return { content: "", toolCalls: [{ id: `call-${n}`, name: toolName, arguments: { amount: n } }] };
    }
    // Turn 3: the model call after the tool turn fails once with a retryable 429.
    if (!failedOnce) {
      failedOnce = true;
      throw new ModelProviderHttpError("busy", 429);
    }
    answers.push("done");
    return { content: "done" };
  });
  return { generate, answers };
}

function fixture(store: runs.DurableRunStore, variant: Variant, readOnly: boolean) {
  const trace = new InMemoryTraceSink();
  const execute = vi.fn(async () => ({ ok: true }));
  const toolName = readOnly ? "lookup" : "charge";
  const model = scriptedModel(toolName, variant.varyArguments);
  const runtime = new OmegaRuntime({
    trace,
    ...(variant.journal === false ? { journal: false as const } : {}),
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate: model.generate }),
    tools: new ToolRegistry().register(defineTool({
      name: toolName,
      description: readOnly ? "Read a value." : "Charge the customer's card.",
      inputSchema: { type: "object", properties: { amount: { type: "number" } } },
      ...(readOnly ? { annotations: { readOnly: true } } : {}),
      execute
    }))
  });
  const agent: AgentSpec = {
    id: "side-effects", name: "Side effects", instructions: "Do the task.", model: "script",
    sandbox: { mode: "none" }, tools: [toolName]
  };
  return { controller: new runs.DurableRunController({ store, runtime, trace }), execute, generate: model.generate, agent };
}

describe.each(["memory", "file"] as const)("durable run retry after an unsaved side effect (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-retry-side-effects-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it.each(variants)("does not re-run a non-readOnly tool whose turn was never checkpointed ($label)", async (variant) => {
    const worker = fixture(reopen(), variant, false);
    const first = await worker.controller.start(worker.agent, { input: "Charge the card once." }, { retry });
    expect(worker.execute).toHaveBeenCalledTimes(1);
    // Drive any queued retry past its eligibility time.
    vi.setSystemTime(epoch + 10_000);
    await worker.controller.dispatchNext();
    const final = await reopen().get(first.id);
    // The external effect happened exactly once across the whole durable run.
    expect(worker.execute).toHaveBeenCalledTimes(1);
    // The attempt is terminal: it cannot be safely replayed from input.
    expect(final).toMatchObject({ id: first.id, status: "failed", error: "busy" });
    expect(await worker.controller.dispatchNext()).toBeUndefined();
    expect(worker.execute).toHaveBeenCalledTimes(1);
  });

  it.each(variants)("still retries when only a readOnly tool ran in the unsaved window ($label)", async (variant) => {
    const worker = fixture(reopen(), variant, true);
    const first = await worker.controller.start(worker.agent, { input: "Read the value." }, { retry });
    expect(first).toMatchObject({ status: "queued", metadata: { durableRunRetry: { attempt: 2 } } });
    vi.setSystemTime(epoch + 10_000);
    expect(await worker.controller.dispatchNext()).toMatchObject({ id: first.id, status: "succeeded", output: { content: "done" } });
    expect(worker.execute.mock.calls.length).toBeGreaterThanOrEqual(1);
  });
});
