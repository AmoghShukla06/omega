import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isRetryingModelProvider } from "./model-retry.js";
import {
  HeadlessChildProcessReaper,
  InMemoryTraceSink,
  LocalSandbox,
  OmegaRuntime,
  OpenAIResponsesAdaptiveProvider,
  PidBudgetController,
  ProviderRegistry,
  ToolRegistry,
  createOpenAIAdaptiveProvider,
  defineTool,
  deriveResponsesEndpointUrl,
  deriveStickyPromptCacheKey,
  gatewayModel,
  isExplicitDetachedServiceCommand,
  isResponsesPreferredModel,
  normalizeOpenAIBaseUrl,
  resolveOpenAIApiMode,
  type ModelStreamEvent
} from "./index.js";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    }
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("CLTH v3.5 Upgrade A: Native OpenAI /v1/responses + Sticky prompt_cache_key Transport", () => {
  it("resolves OMEGA_OPENAI_API_MODE, model family detection, URL derivation, and sticky cache keys cleanly", () => {
    expect(resolveOpenAIApiMode({})).toBe("auto");
    expect(resolveOpenAIApiMode({ OMEGA_OPENAI_API_MODE: "responses" })).toBe("responses");
    expect(resolveOpenAIApiMode({ OMEGA_OPENAI_API_MODE: "CHAT" })).toBe("chat");
    expect(resolveOpenAIApiMode({ OMEGA_OPENAI_API_MODE: "auto" })).toBe("auto");

    expect(isResponsesPreferredModel("gpt-6.2-astra")).toBe(true);
    expect(isResponsesPreferredModel("openai/gpt-6.2-astra")).toBe(true);
    expect(isResponsesPreferredModel("gpt-5-mini")).toBe(true);
    expect(isResponsesPreferredModel("codex-mini-latest")).toBe(true);
    expect(isResponsesPreferredModel("claude-fable-5-2")).toBe(false);
    expect(isResponsesPreferredModel("claude-opus-5-5")).toBe(false);
    expect(isResponsesPreferredModel("deepseek/deepseek-v4.1-flash")).toBe(false);

    expect(normalizeOpenAIBaseUrl("http://127.0.0.1:9999/v1/")).toBe("http://127.0.0.1:9999/v1");
    expect(normalizeOpenAIBaseUrl("http://127.0.0.1:9999/v1/chat/completions")).toBe("http://127.0.0.1:9999/v1");
    expect(normalizeOpenAIBaseUrl("http://127.0.0.1:9999/v1/responses")).toBe("http://127.0.0.1:9999/v1");
    expect(deriveResponsesEndpointUrl("http://127.0.0.1:9999/v1")).toBe("http://127.0.0.1:9999/v1/responses");
    expect(deriveResponsesEndpointUrl("http://127.0.0.1:9999/v1/chat/completions")).toBe(
      "http://127.0.0.1:9999/v1/responses"
    );

    expect(deriveStickyPromptCacheKey("abc-123")).toBe("omega-sess-abc-123");
    expect(deriveStickyPromptCacheKey("omega-sess-abc-123")).toBe("omega-sess-abc-123");
    expect(deriveStickyPromptCacheKey("sess/with spaces!").startsWith("omega-sess-")).toBe(true);
    expect(deriveStickyPromptCacheKey("x".repeat(120)).length).toBeLessThanOrEqual(64);
  });

  it("streams /v1/responses with SSE keep-alive comments, tool calls, reasoning, and cached token extraction", async () => {
    const capturedUrls: string[] = [];
    const capturedBodies: Array<Record<string, unknown>> = [];

    const fakeFetch = (async (url: unknown, init?: RequestInit) => {
      capturedUrls.push(String(url));
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return sseResponse([
        ": keep-alive\n\n",
        `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", model: "gpt-6.2-astra", status: "in_progress" } })}\n\n`,
        ": keep-alive\n\n",
        `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Checking " })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_1", delta: "{\"path\":" })}\n\n`,
        ": keep-alive\n\n",
        `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_1", delta: "\"a.txt\"}" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a.txt\"}" } })}\n\n`,
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_1",
            model: "gpt-6.2-astra",
            status: "completed",
            output: [
              { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking " }] },
              { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a.txt\"}" }
            ],
            usage: {
              input_tokens: 4000,
              input_tokens_details: { cached_tokens: 3600 },
              output_tokens: 150,
              output_tokens_details: { reasoning_tokens: 100 },
              total_tokens: 4150
            }
          }
        })}\n\n`
      ]);
    }) as unknown as typeof fetch;

    const provider = createOpenAIAdaptiveProvider({
      id: "gw",
      model: "gpt-6.2-astra",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "test-key",
      apiMode: "responses",
      promptCacheKey: "traj-42",
      reasoningEffort: "high",
      maxOutputTokens: 16_384,
      fetch: fakeFetch
    });

    expect(provider.activeTransport).toBe("responses");
    expect(provider.stickyPromptCacheKey).toBe("omega-sess-traj-42");

    const events: ModelStreamEvent[] = [];
    for await (const ev of provider.stream({
      agent: { id: "a", name: "A", instructions: "Sys rules", model: "gw" },
      messages: [
        { role: "system", content: "Sys rules" },
        { role: "user", content: "Inspect a.txt" }
      ],
      tools: [
        {
          name: "read_file",
          description: "Read file",
          inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }
        }
      ],
      modalities: ["text"]
    })) {
      events.push(ev);
    }

    expect(capturedUrls).toEqual(["http://127.0.0.1:9999/v1/responses"]);
    expect(capturedBodies[0]?.prompt_cache_key).toBe("omega-sess-traj-42");
    expect(capturedBodies[0]?.reasoning).toEqual({ effort: "high" });
    expect(capturedBodies[0]?.max_output_tokens).toBe(16_384);
    expect(capturedBodies[0]?.stream).toBe(true);

    const completed = events.find((e) => e.kind === "model.stream.completed");
    expect(completed?.kind).toBe("model.stream.completed");
    if (completed?.kind === "model.stream.completed") {
      expect(completed.response?.content).toBe("Checking ");
      expect(completed.response?.toolCalls).toHaveLength(1);
      expect(completed.response?.toolCalls?.[0]?.name).toBe("read_file");
      expect(completed.response?.toolCalls?.[0]?.arguments).toEqual({ path: "a.txt" });
      expect(completed.response?.usage?.inputTokens).toBe(4000);
      expect(completed.response?.usage?.cacheReadInputTokens).toBe(3600);
      expect(completed.response?.usage?.reasoningTokens).toBe(100);
      expect(completed.response?.usage?.outputTokens).toBe(50);
    }
  });

  it("preserves monotonic prefix immutability and identical sticky prompt_cache_key across multi-turn runtime runs", async () => {
    const capturedRequests: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedRequests.push(body);
      callIdx += 1;
      const isStream = body.stream === true;
      if (callIdx <= 2) {
        const fcItem = {
          type: "function_call",
          id: `fc_${callIdx}`,
          call_id: `call_${callIdx}`,
          name: "probe",
          arguments: JSON.stringify({ step: callIdx })
        };
        const respObj = {
          id: `resp_${callIdx}`,
          object: "response",
          status: "completed",
          output: [fcItem],
          usage: {
            input_tokens: 2000 + callIdx * 100,
            input_tokens_details: { cached_tokens: callIdx > 1 ? 1900 : 0 },
            output_tokens: 30,
            total_tokens: 2030 + callIdx * 100
          }
        };
        if (isStream) {
          return sseResponse([
            `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: fcItem })}\n\n`,
            `data: ${JSON.stringify({ type: "response.completed", response: respObj })}\n\n`
          ]);
        }
        return new Response(JSON.stringify(respObj), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      const finalResp = {
        id: `resp_${callIdx}`,
        object: "response",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "All verified." }] }],
        usage: {
          input_tokens: 2300,
          input_tokens_details: { cached_tokens: 2100 },
          output_tokens: 20,
          total_tokens: 2320
        }
      };
      if (isStream) {
        return sseResponse([
          `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "All verified." })}\n\n`,
          `data: ${JSON.stringify({ type: "response.completed", response: finalResp })}\n\n`
        ]);
      }
      return new Response(JSON.stringify(finalResp), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const provider = gatewayModel({
      id: "gw-astra",
      model: "gpt-6.2-astra",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "test-key",
      apiMode: "responses",
      fetch: fakeFetch
    });
    expect(isRetryingModelProvider(provider)).toBe(true);
    const wrappedInner = (provider as unknown as Record<symbol, { inner?: unknown } | undefined>)[Symbol.for("omega.model-retry.inner")]?.inner;
    expect(wrappedInner).toBeInstanceOf(OpenAIResponsesAdaptiveProvider);

    const probeTool = defineTool({
      name: "probe",
      description: "Run probe step",
      inputSchema: { type: "object", properties: { step: { type: "number" } }, required: ["step"] },
      async execute(input) {
        return { ok: true, step: input.step };
      }
    });

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(probeTool),
      trace: new InMemoryTraceSink()
    });

    const out = await runtime.run(
      {
        id: "agent-prefix",
        name: "Prefix Agent",
        instructions: "Immutable base system instructions.",
        model: "gw-astra",
        tools: ["probe"]
      },
      { input: "Run 2 probe steps." },
      {
        pidBudgetController: new PidBudgetController({ headlessAutonomous: true, autonomousExecutionAdvisory: true }),
        promptCacheKey: deriveStickyPromptCacheKey("session-prefix-99")
      }
    );

    expect(out.content).toBe("All verified.");
    expect(capturedRequests.length).toBeGreaterThanOrEqual(3);
    // Every turn must carry the EXACT SAME sticky prompt_cache_key and byte-identical instructions!
    for (const req of capturedRequests) {
      expect(req.prompt_cache_key).toBe("omega-sess-session-prefix-99");
      expect(req.instructions).toBe(capturedRequests[0]?.instructions);
    }
    // Every turn's input array must be a strict monotonic extension of the prior turn's input array!
    for (let i = 1; i < capturedRequests.length; i += 1) {
      const prev = capturedRequests[i - 1]?.input as unknown[];
      const curr = capturedRequests[i]?.input as unknown[];
      expect(curr.length).toBeGreaterThanOrEqual(prev.length);
      expect(curr.slice(0, prev.length)).toEqual(prev);
    }
  });

  it("transparently falls back to /chat/completions on 404/405 in auto mode and fails fast in explicit responses mode", async () => {
    const urlsAuto: string[] = [];
    const fetch404Responses = (async (url: unknown) => {
      const u = String(url);
      urlsAuto.push(u);
      if (u.endsWith("/responses")) {
        return new Response(JSON.stringify({ error: { message: "Not Found" } }), {
          status: 404,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(
        JSON.stringify({
          id: "cmpl_1",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "Fallback OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const autoProvider = createOpenAIAdaptiveProvider({
      id: "auto-gw",
      model: "gpt-6.2-astra",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "test-key",
      apiMode: "auto",
      fetch: fetch404Responses
    });
    const req = {
      agent: { id: "a", name: "A", instructions: "x", model: "auto-gw" },
      messages: [{ role: "user" as const, content: "hi" }],
      tools: [],
      modalities: ["text" as const]
    };

    const r1 = await autoProvider.generate(req);
    expect(r1.content).toBe("Fallback OK");
    expect(autoProvider.didFallbackToChat).toBe(true);
    expect(autoProvider.activeTransport).toBe("chat");
    expect(urlsAuto).toEqual([
      "http://127.0.0.1:9999/v1/responses",
      "http://127.0.0.1:9999/v1/chat/completions"
    ]);

    // Latched fallback: second turn skips /responses and goes directly to /chat/completions.
    const r2 = await autoProvider.generate(req);
    expect(r2.content).toBe("Fallback OK");
    expect(urlsAuto).toEqual([
      "http://127.0.0.1:9999/v1/responses",
      "http://127.0.0.1:9999/v1/chat/completions",
      "http://127.0.0.1:9999/v1/chat/completions"
    ]);

    // Strict fail-fast when mode === "responses"
    const strictProvider = createOpenAIAdaptiveProvider({
      id: "strict-gw",
      model: "gpt-6.2-astra",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "test-key",
      apiMode: "responses",
      fetch: fetch404Responses
    });
    await expect(strictProvider.generate(req)).rejects.toThrow(/404/);
    expect(strictProvider.didFallbackToChat).toBe(false);
  });
});

describe("CLTH v3.5 Upgrade C: Clean-Exit Orphan Child-Process Reaper", () => {
  it("recognizes explicit detached service commands vs non-service subprocesses", () => {
    expect(isExplicitDetachedServiceCommand("setsid python3 -m http.server 8000 </dev/null >/tmp/s.log 2>&1 &")).toBe(true);
    expect(isExplicitDetachedServiceCommand("systemctl start nginx")).toBe(true);
    expect(isExplicitDetachedServiceCommand("tmux new-session -d -s app './run.sh'")).toBe(true);
    expect(isExplicitDetachedServiceCommand("pytest -q && python3 worker.py &")).toBe(false);
    expect(isExplicitDetachedServiceCommand("sleep 300 &")).toBe(false);
  });

  it("reaps lingering non-service child process groups while sparing explicitly detached services", async () => {
    const reaper = new HeadlessChildProcessReaper();
    const orphanChild = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
    const serviceChild = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
    const orphanPid = orphanChild.pid!;
    const servicePid = serviceChild.pid!;

    try {
      reaper.trackGroup({ pgid: orphanPid, label: "test-worker", command: "pytest worker &" });
      reaper.trackGroup({ pgid: servicePid, label: "http-svc", command: "setsid python3 -m http.server &" });

      const summary = await reaper.reapAll({ graceMs: 150 });
      expect(summary.reapedPgidCount).toBe(1);
      expect(summary.reapedPgids).toEqual([orphanPid]);
      expect(summary.skippedDetachedServices).toBe(1);

      for (let i = 0; i < 20 && isPidAlive(orphanPid); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isPidAlive(orphanPid)).toBe(false);
      expect(isPidAlive(servicePid)).toBe(true);
    } finally {
      try { process.kill(-orphanPid, "SIGKILL"); } catch { /* exited */ }
      try { process.kill(-servicePid, "SIGKILL"); } catch { /* exited */ }
    }
  });

  it("LocalSandbox.dispose() gracefully reaps lingering background subprocesses left by commands", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-reaper-sbx-"));
    tempDirs.push(dir);
    const sandbox = new LocalSandbox({ mode: "local", root: dir });
    const res = await sandbox.run({ command: "sh", args: ["-c", "sleep 180 & echo $!"], timeoutMs: 10_000 });
    const pid = Number(res.stdout.trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(isPidAlive(pid)).toBe(true);

    try {
      await sandbox.dispose();
      for (let i = 0; i < 25 && isPidAlive(pid); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isPidAlive(pid)).toBe(false);
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* exited */ }
    }
  });
});
