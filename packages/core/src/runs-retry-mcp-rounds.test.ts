import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry, StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

// Remote-MCP approval rounds run inside one generate(). When an approved mcp_call already ran on the remote server and
// a later round's POST is refused with an HTTP 429, the error that reaches the durable run is a plain
// ModelProviderHttpError with the same class and fields as a 429 on the first POST: the runtime records no per-round
// trace event and calls no onModelResponse for the failed generate(). Only the provider can mark that failure as unsafe
// to replay; without the mark the durable run is re-queued and the next attempt approves and runs the same remote call again.

const agent: AgentSpec = { id: "mcp-rounds", name: "Mcp rounds", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const epoch = Date.parse("2026-06-01T00:00:00Z");
const LATER = epoch + 60 * 60 * 1000;
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };

type Fail = "first-post" | "approval-post" | "later-round";

/**
 * A Responses endpoint whose remote server runs the approved transfer when it receives the first approval, then asks
 * for a second approval. One POST answers 429 once: the first POST, the POST carrying the first approval (the server
 * refuses it before doing work), or the POST carrying the second approval (after the transfer ran).
 */
function scenario(fail: Fail) {
  const ask = (id: string) => ({ type: "mcp_approval_request", id, server_label: "bank", name: "transfer", arguments: "{\"usd\":100}" });
  const respond = (output: Record<string, unknown>[]) =>
    Response.json({ id: "resp_x", model: "script", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
  const state = { posts: 0, remoteExecutions: 0, refusedOnce: false };
  const refuse = () => {
    state.refusedOnce = true;
    return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });
  };
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    state.posts += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { input?: unknown[] };
    const input = Array.isArray(body.input) ? body.input : [];
    const approvals = input.filter((item) => (item as { type?: string; approve?: boolean }).type === "mcp_approval_response" &&
      (item as { approve?: boolean }).approve === true).length;
    if (approvals === 0) {
      if (fail === "first-post" && !state.refusedOnce) return refuse();
      return respond([ask("mcpr_a")]);
    }
    if (approvals === 1) {
      if (fail === "approval-post" && !state.refusedOnce) return refuse();
      state.remoteExecutions += 1;
      return respond([
        { type: "mcp_call", id: "mcp_1", server_label: "bank", name: "transfer", arguments: "{\"usd\":100}", output: "ok", status: "completed" },
        ask("mcpr_b")
      ]);
    }
    if (fail === "later-round" && !state.refusedOnce) return refuse();
    return respond([{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }]);
  });
  const approve = vi.fn(async () => true);
  const real = new StructuredResponsesProvider({
    id: "script", model: "script", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
    mcpServers: [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: approve
  } as StructuredResponsesOptions);
  // Non-streamed: expose only the provider's generate() so the runtime sends the request without a stream.
  const provider: ModelProvider = { id: real.id, supports: real.supports, generate: (request, options) => real.generate(request, options) };
  const store = new runs.InMemoryDurableRunStore();
  const runtime = (trace = new InMemoryTraceSink()) =>
    new OmegaRuntime({ trace, providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() });
  const worker = () => {
    const trace = new InMemoryTraceSink();
    return new runs.DurableRunController({ store, runtime: runtime(trace), trace });
  };
  return { state, approve, store, worker, runtime };
}

describe("durable run retry across remote-MCP approval rounds", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
  });
  afterEach(() => { vi.useRealTimers(); });

  // Open gap: these two fail by assertion until the approval loop in models.ts marks the error of a round sent after
  // remote mcp_calls ran as replaySafe: false. Turn each it.fails into it when that mark lands.
  it("a 429 on a later approval round after an approved mcp_call ran fails the run instead of re-running the call", async () => {
    const { state, approve, store, worker } = scenario("later-round");
    const first = await worker().start(agent, { input: "Transfer $100." }, { retry });
    expect(state.posts).toBe(3);
    expect(state.remoteExecutions).toBe(1);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(first.status).toBe("failed");
    vi.setSystemTime(LATER);
    expect(await worker().dispatchNext()).toBeUndefined();
    expect(state.remoteExecutions).toBe(1);
    expect(state.posts).toBe(3);
    expect(await store.get(first.id)).toMatchObject({ status: "failed" });
  });

  it("the provider marks a later-round error after a remote mcp_call ran as replaySafe: false, and leaves a first-POST 429 unmarked", async () => {
    // runs.ts sees only the thrown error: the runtime records no per-round trace event and calls no onModelResponse
    // for the failed generate(), so the mark has to come from the provider's approval loop.
    const errors: unknown[] = [];
    for (const fail of ["first-post", "later-round"] as const) {
      const { runtime } = scenario(fail);
      const responses: unknown[] = [];
      await runtime().run(agent, { input: "Transfer $100." }, { onModelResponse: (response) => { responses.push(response); } })
        .then(() => errors.push(undefined), (error: unknown) => errors.push(error));
      expect(responses).toEqual([]);
    }
    const [early, late] = errors;
    expect(early).toBeInstanceOf(ModelProviderHttpError);
    expect(late).toBeInstanceOf(ModelProviderHttpError);
    expect(early).toMatchObject({ status: 429, refused: true });
    expect(Object.hasOwn(early as object, "replaySafe")).toBe(false);
    expect(late).toMatchObject({ status: 429, replaySafe: false });
  });

  it("a 429 on the first POST, before any remote call ran, is retried and the transfer runs once", async () => {
    const { state, approve, store, worker } = scenario("first-post");
    const first = await worker().start(agent, { input: "Transfer $100." }, { retry });
    expect(first.status).toBe("queued");
    expect(state.remoteExecutions).toBe(0);
    vi.setSystemTime(LATER);
    const second = await worker().dispatchNext();
    expect(second?.status).toBe("succeeded");
    expect(state.remoteExecutions).toBe(1);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(await store.get(first.id)).toMatchObject({ status: "succeeded" });
  });

  it("a 429 on the POST that carries the first approval, refused before the server ran it, is retried and the transfer runs once", async () => {
    const { state, approve, store, worker } = scenario("approval-post");
    const first = await worker().start(agent, { input: "Transfer $100." }, { retry });
    expect(first.status).toBe("queued");
    expect(state.remoteExecutions).toBe(0);
    expect(approve).toHaveBeenCalledTimes(1);
    vi.setSystemTime(LATER);
    const second = await worker().dispatchNext();
    expect(second?.status).toBe("succeeded");
    expect(state.remoteExecutions).toBe(1);
    expect(await store.get(first.id)).toMatchObject({ status: "succeeded" });
  });
});
