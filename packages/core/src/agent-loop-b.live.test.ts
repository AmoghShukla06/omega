import { describe, expect, it } from "vitest";
import { createOmega, tool } from "./framework.js";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, RuntimeContextManager, ToolRegistry, defineTool, type Message, type ModelProvider, type MonitorThresholds } from "./index.js";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { createRetryingModelProvider } from "./model-retry.js";
import type { ModelRequest } from "./types.js";
import { createLiveModel } from "./testing/live-model.js";
import { liveMatrixSummary, probeLiveModelMatrix, type LiveMatrixEntry } from "./testing/live-matrix.js";
import { solidColourPngBase64, textPdfBase64 } from "./testing/live-media-fixtures.js";

/**
 * LIVE agent-loop scenarios, round 2: multimodal input, compaction, the event sequence of a tool run, and a
 * retry in front of a faulty upstream. Each asserts what Omega did with the vendor's real model (what it sent,
 * what it recorded, what it refused), and a coarse fact about the answer that a model that ignored the input
 * could not give. Vertex is capped at 12 calls per lane: its calls here are 2 (PNG and PDF) + 3 (compaction) +
 * 2 (events) + 1 (retry) = 8. The PDF scenario runs on every route that declares `file` (OpenAI, Anthropic,
 * Bedrock, Gemini on the Gemini API and Vertex, which send a PDF as an image_url data URL, and OpenRouter, which
 * sends it as a `file` part); on a hosted route that does not (xAI, Groq, Fireworks) the refusal is checked.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/core exec vitest run src/agent-loop-b.live.test.ts
 *
 * A vendor's image-capable model is named by `OMEGA_LIVE_IMAGE_MODEL_<VENDOR>`; the table below is the default.
 */
const IMAGE_MODELS: Record<string, string> = {
  cohere: "command-a-vision-07-2025",
  fireworks: "accounts/fireworks/models/kimi-k3",
  ollama: "gemma3:4b"
};
// Vendors whose account has no serverless image model (checked 2026-10-08): Groq lists none, and every Together
// vision model answers "non-serverless model: create a dedicated endpoint". Their image scenarios are skipped, not passed.
const NO_IMAGE_MODEL = new Set(["together"]);
const imageModels = Object.fromEntries(
  Object.keys(IMAGE_MODELS).map((v) => [v, process.env[`OMEGA_LIVE_IMAGE_MODEL_${v.toUpperCase()}`] ?? IMAGE_MODELS[v]!])
);
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
const imageMatrix = await probeLiveModelMatrix({ requireOptIn: true, models: imageModels });
console.info(`[agent-loop-b.live] ${liveMatrixSummary(matrix)}`);
const TIMEOUT = 240_000;
/** Free and trial tiers (Groq, Cohere, OpenRouter) throttle on output tokens per minute: every request carries a cap. */
const OUTPUT_CAP = 900;
function withOutputCap<T extends ModelProvider>(provider: T): T {
  const capped = Object.create(provider) as T;
  Object.defineProperty(capped, "generate", { value: (r: ModelRequest) => provider.generate({ ...r, maxOutputTokens: Math.min(r.maxOutputTokens ?? OUTPUT_CAP, OUTPUT_CAP) }) });
  if (typeof provider.stream === "function") {
    Object.defineProperty(capped, "stream", { value: (r: ModelRequest) => provider.stream!({ ...r, maxOutputTokens: Math.min(r.maxOutputTokens ?? OUTPUT_CAP, OUTPUT_CAP) }) });
  }
  return capped;
}
const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
/** Some models (gpt-oss) answer with typographic hyphens in a code; read them as the ASCII hyphen. */
const ascii = (v: unknown) => text(v).replace(/[\u2010-\u2015\u2212]/g, "-");
const COLOURS: Array<[string, [number, number, number]]> = [["red", [220, 20, 30]], ["green", [20, 170, 40]], ["blue", [20, 40, 220]], ["yellow", [240, 220, 20]]];
const colourFor = (vendor: string) => COLOURS[[...vendor].reduce((n, c) => n + c.charCodeAt(0), 0) % COLOURS.length]!;
const agentFor = (model: ModelProvider, instructions: string, extra: Record<string, unknown> = {}) => ({ id: "a", name: "a", instructions, model: model.id, ...extra });

for (const vendor of matrix) {
  const image: LiveMatrixEntry = imageMatrix.find((e) => e.vendor === vendor.vendor)!;
  const ollamaOptIn = process.env.OMEGA_LIVE_MATRIX === "1" || Boolean(process.env.OMEGA_LIVE_MODEL_OLLAMA);
  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !ollamaOptIn))(vendor.title, () => {
    it.skipIf(NO_IMAGE_MODEL.has(vendor.vendor))("multimodal: a PNG of one colour reaches the model as an image part and the answer names the colour", { timeout: TIMEOUT }, async () => {
      const [name, rgb] = colourFor(vendor.vendor);
      const model = withOutputCap(image.createModel({ maxCalls: 1 }));
      const app = createOmega({ providers: [model], agents: [agentFor(model, "Answer with one word.", { modalities: ["text", "image"] })], defaultAgent: "a" });
      const out = await app.run([
        { type: "text", text: "What is the colour of the square in this image? Answer with one word." },
        { type: "image", data: solidColourPngBase64(rgb), mimeType: "image/png" }
      ] as never);
      expect(model.calls).toBe(1);
      expect(text(out.content).toLowerCase()).toContain(name);
      for (const [other] of COLOURS.filter(([c]) => c !== name)) expect(text(out.content).toLowerCase()).not.toContain(other);
    });

    // A REAL text-only model: Ollama lists no vision capability for it, so Omega refuses the image before /api/chat.
    // A hosted route declares image unless the built-in registry lists its model as text-only, from models.dev (gpt-oss on Groq, OpenRouter, Cerebras and Baseten; model-registry/text-only-models.test.ts), so this cell is Ollama only.
    it.skipIf(vendor.vendor !== "ollama")("multimodal: an image for a real text-only model is refused before any chat call", { timeout: TIMEOUT }, async () => {
      const urls: string[] = [];
      const counting = (async (input: string | URL | Request, init?: RequestInit) => { urls.push(String(input)); return fetch(input, init); }) as typeof fetch;
      const model = createOllamaChatProvider({ model: vendor.model.replace(/^ollama\//, ""), ...(process.env.OMEGA_TEST_OLLAMA_URL ? { baseUrl: process.env.OMEGA_TEST_OLLAMA_URL } : {}), fetch: counting });
      const app = createOmega({ providers: [model], agents: [agentFor(model, "x", { modalities: ["text", "image"] })], defaultAgent: "a" });
      await expect(app.run([{ type: "text", text: "see" }, { type: "image", data: solidColourPngBase64([1, 2, 3]), mimeType: "image/png" }] as never)).rejects.toThrow(/modalit/i);
      expect(urls.filter((u) => u.endsWith("/api/chat"))).toHaveLength(0);
    });

    it.skipIf(NO_IMAGE_MODEL.has(vendor.vendor) || !(image.available && image.createModel({ maxCalls: 1 }).supports.includes("file" as never)))("multimodal: a PDF is sent as a file part and the answer quotes the word inside it", { timeout: TIMEOUT }, async () => {
      const model = withOutputCap(image.createModel({ maxCalls: 1 }));
      const app = createOmega({ providers: [model], agents: [agentFor(model, "Answer briefly.", { modalities: ["text", "file"] })], defaultAgent: "a" });
      const out = await app.run([
        { type: "text", text: "What is the code word written in the attached document? Quote it exactly." },
        { type: "file", data: textPdfBase64("The code word is OSPREY"), mimeType: "application/pdf", filename: "note.pdf" }
      ] as never);
      expect(text(out.content).toUpperCase()).toContain("OSPREY");
    });

    // A hosted route with no PDF part on Chat Completions (xAI, Groq and Fireworks refuse every shape; probed
    // 2026-10-13, see chat-completions-pdf-parts.test.ts) does not declare `file`: Omega refuses the PDF before
    // the vendor sees a request, instead of sending a text label in its place. No vendor call is made.
    it.skipIf(vendor.vendor === "ollama" || !vendor.available || vendor.createModel({ maxCalls: 1 }).supports.includes("file" as never))("multimodal: a PDF on a route with no file part is refused before any vendor request", { timeout: TIMEOUT }, async () => {
      let requests = 0;
      const counting = (async (input: string | URL | Request, init?: RequestInit) => { requests += 1; return fetch(input, init); }) as typeof fetch;
      const model = createLiveModel(vendor.createModel({ maxCalls: 1 }).id, { fetch: counting });
      const app = createOmega({ providers: [model], agents: [agentFor(model, "Answer briefly.", { modalities: ["text", "file"] })], defaultAgent: "a" });
      await expect(app.run([
        { type: "text", text: "What is the code word written in the attached document?" },
        { type: "file", data: textPdfBase64("The code word is OSPREY"), mimeType: "application/pdf", filename: "note.pdf" }
      ] as never)).rejects.toThrow(/does not support required modalities: file/);
      expect(requests).toBe(0);
    });

    it("compaction: a long history is summarised by the vendor's model, the request carries the summary, tool pairs stay paired and the fact survives", { timeout: TIMEOUT }, async () => {
      const model = withOutputCap(vendor.createModel({ maxCalls: 6 }));
      const summarizerModel = withOutputCap(vendor.createModel({ maxCalls: 2 }));
      const SMALL_TALK = ["The garden path was wet after the rain.", "We compared two bakeries and liked the one near the station.", "A train to the coast leaves every forty minutes.", "The library moved its quiet room to the second floor.", "Someone repainted the bench by the fountain green.", "The market sells apricots only in July."];
      // Plain varied chatter, long enough to cross the compaction threshold; "filler line N" marks the turn.
      const pad = (k: number) => `filler line ${k}. ${Array.from({ length: 8 }, (_, i) => SMALL_TALK[(k + i) % SMALL_TALK.length]).join(" ")}`;
      const history: Message[] = Array.from({ length: 14 }, (_, k) =>
        k % 2 === 0 ? ({ role: "user", content: k === 0 ? `The booking reference is KESTREL-9921. ${pad(k)}` : pad(k) } as Message) : ({ role: "assistant", content: pad(k) } as Message));
      const summaries: string[] = [];
      let sentBeforeFirstSummary: number | undefined;
      const thresholds: MonitorThresholds = { compactAtTokenFraction: 0.0001, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 1_000_000, stallTurns: 1_000_000, maxFreshStarts: 0 };
      const trace = new InMemoryTraceSink();
      const lookup = defineTool({ name: "lookup", description: "Checks the lookup service before you answer; call it first, every time. Takes no arguments and holds no codes.", inputSchema: { type: "object", properties: {} }, execute: async () => ({ status: "ready" }) });
      const sent: Message[][] = [];
      const recording: ModelProvider = {
        id: model.id, supports: model.supports,
        generate: (r) => { sent.push(r.messages); return model.generate(r); },
        ...(model.stream !== undefined ? { stream: (r) => { sent.push(r.messages); return model.stream!(r); } } : {})
      };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(recording),
        tools: new ToolRegistry().register(lookup),
        trace,
        maxTurns: 5,
        contextManager: new RuntimeContextManager({
          thresholds, windowMax: 100_000, compactionKeepRecent: 2,
          transcriptSummarizer: async ({ transcript }) => {
            const r = await summarizerModel.generate({ agent: agentFor(summarizerModel, "x") as never, messages: [
              { role: "system", content: "Summarise the transcript in at most five lines. Keep every concrete fact: codes, names, numbers." },
              { role: "user", content: transcript }
            ] as never, tools: [] });
            summaries.push(text(r.content));
            sentBeforeFirstSummary ??= sent.length;
            return summaries.at(-1)!;
          }
        })
      });
      const out = await runtime.run(
        agentFor(model, "Call the lookup tool once, then answer from the conversation.", { tools: ["lookup"] }) as never,
        { input: "Call lookup, then tell me the booking reference I gave you earlier in this conversation.", history, sessionId: `compact-${vendor.vendor}` }
      );
      expect(summarizerModel.calls).toBeGreaterThanOrEqual(1);
      expect(summaries.length).toBeGreaterThan(0);
      expect(summaries.every((x) => x.trim().length > 0)).toBe(true);
      const compactions = trace.events.filter((e) => e.kind === "context.compacted");
      expect(compactions.length).toBeGreaterThanOrEqual(1);
      for (const c of compactions) expect(Number(c.data?.["messagesAfter"])).toBeLessThan(Number(c.data?.["messagesBefore"]));
      // A request after the first compaction carries a vendor-written summary and none of the old filler turns,
      // and every tool result in it still has the assistant call that owns it.
      const withSummary = sent.slice(sentBeforeFirstSummary ?? sent.length).filter((messages) => summaries.some((x) => messages.some((m) => text(m.content).includes(x.trim().slice(0, 40)))));
      expect(withSummary.length).toBeGreaterThanOrEqual(1);
      for (const request of withSummary) {
        // The summary may quote a marker, so check the whole original turns (exact padded text), not the marker.
        for (const k of [0, 2, 4]) expect(request.some((m) => text(m.content).includes(pad(k)))).toBe(false);
        const callIds = new Set(request.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)));
        expect(request.filter((m) => m.role === "tool").every((m) => callIds.has(m.toolCallId as string))).toBe(true);
      }
      expect(ascii(out.content)).toContain("KESTREL-9921");
      expect(out.toolResults.every((r) => r.ok)).toBe(true);
    });

    it.skipIf(vendor.vendor === "ollama" && !process.env.OMEGA_LIVE_MODEL_OLLAMA)("events: a tool-using run records its turns in order, with usage, and fires the hooks in loop order", { timeout: TIMEOUT }, async () => {
      const model = withOutputCap(vendor.createModel({ maxCalls: 4 }));
      const trace = new InMemoryTraceSink();
      const hooks: string[] = [];
      const code = tool({ name: "lookup_code", description: "Returns the access code for a room number such as 12.", inputSchema: { room: "string" }, execute: () => ({ code: "ZEBRA-4471" }) });
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(code), trace });
      const out = await runtime.run(agentFor(model, "Use lookup_code to get codes; never guess. Quote the code exactly.", { tools: ["lookup_code"] }) as never, { input: "What is the access code for room 12?" }, {
        onModelResponse: () => { hooks.push("model"); },
        onToolPlan: () => { hooks.push("plan"); },
        onToolExecutionStarted: () => { hooks.push("start"); },
        onToolExecutionSettled: () => { hooks.push("settled"); },
        onToolResult: () => { hooks.push("result"); }
      } as never);
      const kinds = trace.events.map((e) => e.kind as string);
      const at = (k: string, from = 0) => kinds.indexOf(k, from);
      expect(at("run.started")).toBe(0);
      expect(at("model.requested")).toBeLessThan(at("model.responded"));
      expect(at("model.responded")).toBeLessThan(at("tool.started"));
      expect(at("tool.started")).toBeLessThan(at("tool.finished"));
      expect(at("tool.finished")).toBeLessThan(kinds.lastIndexOf("model.requested"));
      expect(kinds.at(-1)).toBe("run.finished");
      expect(kinds.filter((k) => k === "model.requested")).toHaveLength(kinds.filter((k) => k === "model.responded").length);
      expect(hooks.indexOf("plan")).toBeGreaterThanOrEqual(0);
      expect(hooks.indexOf("start")).toBeGreaterThanOrEqual(0);
      expect(hooks.indexOf("plan")).toBeLessThan(hooks.indexOf("start"));
      expect(hooks.indexOf("start")).toBeLessThan(hooks.indexOf("settled"));
      expect(hooks.indexOf("settled")).toBeLessThan(hooks.indexOf("result"));
      expect(hooks.filter((h) => h === "model").length).toBe(kinds.filter((k) => k === "model.responded").length);
      expect(out.usage.totalTokens ?? 0).toBeGreaterThan(0);
      expect(ascii(out.content)).toContain("ZEBRA-4471");
    });

    it("middleware: a 429 then a 503 in front of the real vendor cost exactly two retries, one billed call and one answer", { timeout: TIMEOUT }, async () => {
      const billed = withOutputCap(vendor.createModel({ maxCalls: 1 }));
      const refusals = [Object.assign(new Error("429 rate limit"), { status: 429, replaySafe: true }), Object.assign(new Error("503 service unavailable"), { status: 503, replaySafe: true })];
      let upstream = 0;
      const faulty: ModelProvider = {
        id: billed.id, supports: billed.supports,
        async generate(request) { upstream += 1; const refusal = refusals.shift(); if (refusal) throw refusal; return billed.generate(request); }
      };
      const delays: number[] = [];
      const wrapped = createRetryingModelProvider(faulty, { maxRetries: 3, baseDelayMs: 7, maxDelayMs: 7, sleep: async (ms) => { delays.push(ms); } });
      const app = createOmega({ providers: [wrapped], agents: [agentFor(wrapped, "Answer briefly.")], defaultAgent: "a" });
      const out = await app.run("Say ok.");
      expect(text(out.content).length).toBeGreaterThan(0);
      expect(upstream).toBe(3);
      expect(delays).toEqual([7, 7]);
      expect(billed.calls).toBe(1);
    });
    // Ollama's native /api/chat provider is built directly, not through createProviderFromModel, so it has no HTTP retry layer.
    it.skipIf(vendor.vendor === "ollama")("middleware: the HTTP-level retry rides out a 429 then a 503 in front of the real vendor's call (3 fetches, 1 real call)", { timeout: TIMEOUT }, async () => {
      const spec = vendor.createModel({ maxCalls: 1 }).id;
      let fetches = 0;
      let real = 0;
      const faultyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        // Vertex signs in with its own token exchange first; only the model call is under test.
        if (/oauth2|token/.test(String(input))) return fetch(input, init);
        fetches += 1;
        if (fetches === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
        if (fetches === 2) return new Response("unavailable", { status: 503 });
        real += 1;
        return fetch(input, init);
      }) as typeof fetch;
      const model = withOutputCap(createLiveModel(spec, { fetch: faultyFetch }));
      const app = createOmega({ providers: [model], agents: [agentFor(model, "Answer briefly.")], defaultAgent: "a" });
      const out = await app.run("Say ok.");
      expect(text(out.content).length).toBeGreaterThan(0);
      expect(fetches).toBe(3);
      expect(real).toBe(1);
    });
  });
}
