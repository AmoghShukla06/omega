import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry, StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import { OpenAIResponsesMcpApprovalRequiredError } from "./openai-responses-mcp.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

// finding 4: a remote-MCP approval-required error is terminal for a durable run. The approved mcp_calls of
// the failed attempt already ran on the remote server, so re-queueing the run would run them again. The terminal
// mark must also win when the error is the cause of an otherwise retryable error (a 429 or a Retryable).

const agent: AgentSpec = { id: "mcp-retry", name: "Mcp retry", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
const LATER = epoch + 60 * 60 * 1000;

function approvalError(): OpenAIResponsesMcpApprovalRequiredError {
  return new OpenAIResponsesMcpApprovalRequiredError("script", [{ id: "mcpr_2", server: "dice", tool: "roll" }],
    "the turn also calls a function tool, so the answer cannot be sent back on its own");
}

function controller(store: runs.DurableRunStore, provider: ModelProvider) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() });
  return new runs.DurableRunController({ store, runtime, trace });
}

describe.each(["memory", "file"] as const)("durable run retry of a remote-MCP approval-required error (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-retry-mcp-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function expectTerminal(error: () => unknown) {
    const generate = vi.fn<ModelProvider["generate"]>(async () => { throw error(); });
    const worker = controller(reopen(), { id: "script", supports: ["text"], generate });
    const first = await worker.start(agent, { input: "Roll a die." }, { retry });
    expect(first.status).toBe("failed");
    expect(first.error).toContain("approval required by a remote MCP server");
    vi.setSystemTime(LATER);
    expect(await controller(reopen(), { id: "script", supports: ["text"], generate }).dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await reopen().get(first.id)).toMatchObject({ status: "failed" });
  }

  it("fails an OpenAIResponsesMcpApprovalRequiredError on attempt 1 and never calls the provider again", async () => {
    // The real error carries no HTTP status, dispatch evidence, replaySafe or retryAfterMs: only its name marks it.
    const error = approvalError();
    expect(error.name).toBe("OpenAIResponsesMcpApprovalRequiredError");
    expect(error.code).toBe("mcp_approval_required");
    for (const key of ["status", "replaySafe", "refused", "metadata", "retryAfterMs", "cause"]) expect(Object.hasOwn(error, key)).toBe(false);
    await expectTerminal(approvalError);
  });

  it("the approval-required mark wins when it is the cause of a 429", async () => {
    await expectTerminal(() => {
      const outer = new ModelProviderHttpError("Model provider script: approval required by a remote MCP server (dice/roll); busy", 429, 0);
      Object.defineProperty(outer, "cause", { value: approvalError(), enumerable: false, configurable: true, writable: true });
      return outer;
    });
  });

  it("the approval-required mark wins when it is the cause of a Retryable", async () => {
    const Retryable = (runs as Record<string, unknown>).Retryable as (new (message: string, options?: { cause?: unknown }) => Error) | undefined;
    expect(typeof Retryable).toBe("function");
    await expectTerminal(() => {
      const outer = new Retryable!("Model provider script: approval required by a remote MCP server (dice/roll); retry", { cause: approvalError() });
      if (!(outer.cause instanceof OpenAIResponsesMcpApprovalRequiredError)) {
        Object.defineProperty(outer, "cause", { value: approvalError(), enumerable: false, configurable: true, writable: true });
      }
      return outer;
    });
  });

  it("a real Responses provider that already ran an approved mcp_call is not sent again on a later attempt", async () => {
    const ask = (id: string) => ({ type: "mcp_approval_request", id, server_label: "dice", name: "roll", arguments: "{\"sides\":6}" });
    const respond = (output: Record<string, unknown>[]) =>
      Response.json({ id: "resp_1", model: "script", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
    let posts = 0;
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      posts += 1;
      // Odd POSTs open a turn with an approval request; even POSTs answer the approval round: the approved call ran
      // on the remote server, then the server asks again in a turn that also calls a function tool.
      if (posts % 2 === 1) return respond([ask(`mcpr_${posts}`)]);
      return respond([
        { type: "mcp_call", id: `mcp_${posts}`, server_label: "dice", name: "roll", arguments: "{\"sides\":6}", output: "4", status: "completed" },
        ask(`mcpr_${posts}`),
        { type: "function_call", id: `fc_${posts}`, call_id: `call_${posts}`, name: "other", arguments: "{}" }
      ]);
    });
    const approve = vi.fn(async () => true);
    const real = new StructuredResponsesProvider({
      id: "script", model: "script", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
      mcpServers: [{ label: "dice", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: approve
    } as StructuredResponsesOptions);
    // Non-streamed: expose only the provider's generate() so the runtime sends the request without a stream.
    const provider: ModelProvider = { id: real.id, supports: real.supports, generate: (request, options) => real.generate(request, options) };
    const worker = controller(reopen(), provider);
    const first = await worker.start(agent, { input: "Roll a die." }, { retry });
    expect(posts).toBe(2);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(first.status).toBe("failed");
    expect(first.error).toContain("approval required by a remote MCP server");
    vi.setSystemTime(LATER);
    expect(await controller(reopen(), provider).dispatchNext()).toBeUndefined();
    expect(posts).toBe(2);
    expect(approve).toHaveBeenCalledTimes(1);
  });
});
