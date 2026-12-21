import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  createRetryingModelProvider,
  DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS,
  InMemoryOmegaDurableTaskJournalStore,
  ModelStreamStalledError,
  OMEGA_RUN_IN_PROGRESS_ERROR_CODE,
  OmegaRunInProgressError,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "./index.js";

describe("runtime resilience polish: duplicate-run typed error & Chat Completions first-byte timeout", () => {
  it("maps concurrent duplicate journaled runs on the same runId to OmegaRunInProgressError (OMEGA_RUN_IN_PROGRESS)", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let releaseTool!: () => void;
    let enteredTool!: () => void;
    const toolEntered = new Promise<void>((resolve) => {
      enteredTool = resolve;
    });
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let executions = 0;

    const slowTool = defineTool({
      name: "slow_side_effect",
      description: "Performs one slow external side effect",
      inputSchema: { type: "object", properties: { n: { type: "number" } } },
      execute: async () => {
        executions += 1;
        enteredTool();
        await toolGate;
        return { done: true };
      },
    });

    const provider: ModelProvider = {
      id: "dup-model",
      supports: ["text"],
      generate: async (req: ModelRequest): Promise<ModelResponse> => {
        const hasToolResult = req.messages.some((m) => m.role === "tool");
        if (!hasToolResult) {
          return {
            content: "",
            toolCalls: [{ id: "tc-1", name: "slow_side_effect", arguments: { n: 1 } }],
          };
        }
        return { content: "finished" };
      },
    };

    const makeRuntime = () =>
      new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(slowTool),
        streaming: "off",
        journal: { store: journal, runId: "dup-run-42" },
      });
    const spec: AgentSpec = {
      id: "dup-agent",
      name: "Dup Agent",
      model: "dup-model",
      instructions: "Call slow_side_effect once.",
      tools: ["slow_side_effect"],
      sandbox: { mode: "none" },
    };

    const first = makeRuntime().run(spec, { input: "run once" });
    await toolEntered;

    let dupError: unknown;
    try {
      await makeRuntime().run(spec, { input: "run once" });
    } catch (err) {
      dupError = err;
    }

    releaseTool();
    const firstOut = await first;
    expect(firstOut.content).toBe("finished");
    expect(executions).toBe(1);
    expect(dupError).toBeInstanceOf(OmegaRunInProgressError);
    expect((dupError as OmegaRunInProgressError).code).toBe(OMEGA_RUN_IN_PROGRESS_ERROR_CODE);
    expect((dupError as OmegaRunInProgressError).runId).toBe("dup-run-42");
  });

  it("defaults firstByteTimeoutMs to 60s and aborts + retries a silent Chat Completions endpoint well before 3 minutes", async () => {
    expect(DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS).toBe(60_000);
    let attempts = 0;
    const hangingThenGoodFetch: typeof fetch = async (_input, init) => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return new Response(
        JSON.stringify({
          id: "cmpl-ok",
          object: "chat.completion",
          model: "test-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "recovered" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const raw = new ChatCompletionsCompatibleProvider({
      id: "silent-test",
      model: "test-model",
      baseUrl: "http://127.0.0.1:19998/v1",
      apiKey: "test-key",
      fetch: hangingThenGoodFetch,
      firstByteTimeoutMs: 120,
      timeoutMs: 10_000,
    });

    await expect(
      raw.generate({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toBeInstanceOf(ModelStreamStalledError);

    attempts = 0;
    const retrying = createRetryingModelProvider(raw, {
      maxRetries: 2,
      baseDelayMs: 10,
      jitter: "none",
    });
    const result = await retrying.generate({ messages: [{ role: "user", content: "hi" }] });
    expect(result.content).toBe("recovered");
    expect(attempts).toBe(2);
  });
});
