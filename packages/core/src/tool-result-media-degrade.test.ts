import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFullAccessAgentToolkit,
  defineTool,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./index.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import { withOneKeyGatewayEvidence, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { InMemoryTraceSink } from "./tracing.js";

/**
 * A tool returned an image; the next request carried it inside a tool_result and a hop before the model
 * refused it with an HTTP 4xx (a gateway's 400, the relay's 402). The run used to fail there. Now the turn
 * is sent once more with each tool-result media block replaced by a text note, and the run goes on.
 */
const MODEL = "tool-result-media-degrade-model";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const NOTE = "omitted: the model provider refused media in tool results";
const agent: AgentSpec = {
  id: "tool-result-media-degrade-agent", name: "Media reader", instructions: "Read the file.",
  model: MODEL, tools: ["file_read"], sandbox: { mode: "local" }
};

function toolMessages(request: ModelRequest): Message[] {
  return request.messages.filter((message) => message.role === "tool");
}

function carriesToolImage(request: ModelRequest): boolean {
  return toolMessages(request).some((message) => Array.isArray(message.content) && message.content.some((part) => part.type !== "text" && part.type !== "event"));
}

function toolText(request: ModelRequest): string {
  return toolMessages(request)
    .map((message) => typeof message.content === "string" ? message.content : message.content.map((part) => part.type === "text" ? part.text : `<${part.type}>`).join("\n"))
    .join("\n");
}

/** Accepts every request `refuse` lets through and scripts its answers; a refused one throws the typed status. */
class RefusingProvider implements ModelProvider {
  readonly id = MODEL;
  readonly supports = ["text", "image"] as const;
  readonly toolResultMedia: readonly "image"[] = ["image"];
  readonly requests: ModelRequest[] = [];
  readonly limits?: ModelLimits;
  private accepted = 0;

  constructor(
    private readonly script: (accepted: number) => ModelResponse,
    private readonly refuse: (request: ModelRequest, call: number) => number | { readonly status: number; readonly message: string } | undefined,
    limits?: ModelLimits,
    /** One-key gateway transport evidence the refusal carries, as the gateway route attaches it. */
    private readonly evidence?: () => OneKeyGatewayEvidence
  ) {
    if (limits !== undefined) this.limits = limits;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const copy: ModelRequest = { ...request, messages: request.messages.map((message) => ({ ...message })) };
    this.requests.push(copy);
    const refusal = this.refuse(copy, this.requests.length - 1);
    if (refusal !== undefined) {
      const { status, message } = typeof refusal === "number" ? { status: refusal, message: "request refused" } : refusal;
      const error = new ModelProviderHttpError(`Model provider ${this.id} failed: ${status} {"error":{"message":"${message}"}}`, status);
      throw this.evidence === undefined ? error : withOneKeyGatewayEvidence(error, this.evidence());
    }
    const response = this.script(this.accepted);
    this.accepted += 1;
    return response;
  }
}

const readPixel = (): ModelResponse => ({ content: "Reading.", toolCalls: [{ id: "read-image", name: "file_read", arguments: { path: "pixel.png" } }] });
const readNote = (): ModelResponse => ({ content: "Reading the note.", toolCalls: [{ id: "read-note", name: "file_read", arguments: { path: "note.txt" } }] });
const finished = (): ModelResponse => ({ content: "Finished." });

let root: string;
let sandbox: LocalSandbox;
let registry: ToolRegistry;
let trace: InMemoryTraceSink;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-tool-result-media-degrade-"));
  sandbox = new LocalSandbox(root);
  registry = new ToolRegistry();
  const toolkit = createFullAccessAgentToolkit({ enableForge: false, enableCompose: false, enableToolSearch: true });
  for (const tool of toolkit.tools) registry.register(tool);
  trace = new InMemoryTraceSink();
  await writeFile(path.join(root, "pixel.png"), png);
  await writeFile(path.join(root, "note.txt"), "plain words\n");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function runtimeFor(provider: ModelProvider, extra: { modelRetry?: boolean } = {}): OmegaRuntime {
  return new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: registry, sandboxFactory: () => sandbox, trace, ...extra });
}

function degraded(): Array<Record<string, unknown>> {
  return trace.events.filter((event) => event.kind === "model.tool_result_media.degraded").map((event) => event.data as Record<string, unknown>);
}

describe("a provider that refuses media inside a tool_result", () => {
  it.each([400, 402, 413, 415])("(a) a typed %i: the turn is sent once more without the image and the run completes", async (status) => {
    const provider = new RefusingProvider(
      (accepted) => accepted === 0 ? readPixel() : finished(),
      (request) => carriesToolImage(request) ? status : undefined
    );
    const output = await runtimeFor(provider).run(agent, { input: "Read pixel.png." });

    expect(output.content).toBe("Finished.");
    expect(provider.requests).toHaveLength(3);
    expect(carriesToolImage(provider.requests[1]!)).toBe(true);
    expect(carriesToolImage(provider.requests[2]!)).toBe(false);
    expect(toolText(provider.requests[2]!)).toContain(NOTE);
    expect(toolText(provider.requests[2]!)).not.toContain(png.toString("base64"));
    // The retry keeps the conversation shape: same tool-result id, nothing dropped.
    expect(toolMessages(provider.requests[2]!).map((message) => message.toolCallId)).toEqual(toolMessages(provider.requests[1]!).map((message) => message.toolCallId));
    expect(degraded()).toEqual([expect.objectContaining({ status, replaced: 1 })]);
  });

  it("(b) a 401 is not a media refusal: no degrade, the run fails as before", async () => {
    const provider = new RefusingProvider(
      (accepted) => accepted === 0 ? readPixel() : finished(),
      (request) => carriesToolImage(request) ? 401 : undefined
    );
    await expect(runtimeFor(provider).run(agent, { input: "Read pixel.png." })).rejects.toThrow(/401/);
    expect(provider.requests).toHaveLength(2);
    expect(degraded()).toEqual([]);
  });

  it("(c) a 400 without media in any tool result: no degrade, the run fails as before", async () => {
    const provider = new RefusingProvider(
      (accepted) => accepted === 0 ? readNote() : finished(),
      (_request, call) => call === 1 ? 400 : undefined
    );
    await expect(runtimeFor(provider).run(agent, { input: "Read note.txt." })).rejects.toThrow(/400/);
    expect(provider.requests).toHaveLength(2);
    expect(degraded()).toEqual([]);
  });

  it("(d) the stripped retry is refused too: the run fails, and nothing is sent again", async () => {
    const provider = new RefusingProvider(
      (accepted) => accepted === 0 ? readPixel() : finished(),
      (_request, call) => call === 1 ? 400 : call >= 2 ? { status: 400, message: "the second refusal" } : undefined
    );
    // The run fails with the second refusal, not the first one that was degraded.
    await expect(runtimeFor(provider).run(agent, { input: "Read pixel.png." })).rejects.toThrow(/the second refusal/);
    expect(provider.requests).toHaveLength(3);
    expect(carriesToolImage(provider.requests[2]!)).toBe(false);
    expect(degraded()).toHaveLength(1);
  });

  it("(i) a provider without tool-result image support already gets notes: a 400 does not degrade", async () => {
    class NoToolResultMediaProvider extends RefusingProvider {
      override readonly toolResultMedia: readonly "image"[] = [];
    }
    const provider = new NoToolResultMediaProvider(
      (accepted) => accepted === 0 ? readPixel() : finished(),
      (_request, call) => call === 1 ? 400 : undefined
    );
    await expect(runtimeFor(provider).run(agent, { input: "Read pixel.png." })).rejects.toThrow(/400/);
    expect(provider.requests).toHaveLength(2);
    expect(carriesToolImage(provider.requests[1]!)).toBe(false);
    expect(degraded()).toEqual([]);
  });

  it("(e) the turn after a degrade does not send the image again", async () => {
    const provider = new RefusingProvider(
      (accepted) => accepted === 0 ? readPixel() : accepted === 1 ? readNote() : finished(),
      (request) => carriesToolImage(request) ? 400 : undefined
    );
    const output = await runtimeFor(provider).run(agent, { input: "Read pixel.png, then note.txt." });

    expect(output.content).toBe("Finished.");
    // read pixel, refused, stripped retry (reads the note), final turn.
    expect(provider.requests).toHaveLength(4);
    const next = provider.requests[3]!;
    expect(carriesToolImage(next)).toBe(false);
    expect(toolText(next)).toContain(NOTE);
    expect(toolText(next)).toContain("plain words");
    expect(degraded()).toHaveLength(1);
  });

  it("(j) a 400 whose name accessor throws still degrades: its status is read safely, and the getter never breaks the run", async () => {
    const accessorSecret = "HOSTILE_NAME_GETTER_SECRET_7c2e19";
    const primaryFailure = new ModelProviderHttpError(`Model provider ${MODEL} failed: 400 {"error":{"message":"request refused"}}`, 400);
    Object.defineProperty(primaryFailure, "name", {
      configurable: true,
      get() { throw new Error(accessorSecret); }
    });
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: MODEL,
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      async generate(request) {
        requests.push({ ...request, messages: request.messages.map((message) => ({ ...message })) });
        if (carriesToolImage(request)) throw primaryFailure;
        return requests.length === 1 ? readPixel() : finished();
      }
    };
    // The status read goes through the retry classifier's own-field reads, which swallow a throwing getter, so the
    // refusal is still a typed 400 with tool-result media: the turn degrades once and the run completes. The hostile
    // getter neither escapes nor stops the degrade.
    const output = await runtimeFor(provider).run(agent, { input: "Read pixel.png." });

    expect(output.content).toBeTruthy();
    expect(requests).toHaveLength(3);
    expect(carriesToolImage(requests[1]!)).toBe(true);
    expect(carriesToolImage(requests[2]!)).toBe(false);
    expect(degraded()).toHaveLength(1);
  });
});

/** Streams each accepted answer as one delta and completed; a refused request throws before its first chunk. */
class StreamingRefusingProvider implements ModelProvider {
  readonly id = MODEL;
  readonly supports = ["text", "image"] as const;
  readonly toolResultMedia = ["image"] as const;
  readonly requests: ModelRequest[] = [];
  private accepted = 0;

  constructor(
    private readonly script: (accepted: number) => ModelResponse,
    private readonly refuse: (request: ModelRequest) => Error | undefined
  ) {}

  async generate(): Promise<ModelResponse> {
    throw new Error("This provider only streams.");
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const copy: ModelRequest = { ...request, messages: request.messages.map((message) => ({ ...message })) };
    this.requests.push(copy);
    const error = this.refuse(copy);
    if (error !== undefined) throw error;
    const response = this.script(this.accepted);
    this.accepted += 1;
    if (typeof response.content === "string" && response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("a streaming provider that refuses media inside a tool_result", () => {
  // The trace summarises stream content as {type: "text", length} (streaming.ts summarizeContent), never the text.
  const streamedTextLengths = (): unknown[] => trace.events
    .filter((event) => event.kind === "model.stream.delta")
    .map((event) => ((event.data as Record<string, unknown>).content as Record<string, unknown> | undefined)?.length);

  it("(h) a 400 before the first chunk: one degrade, nothing streamed twice, and the run completes", async () => {
    const provider = new StreamingRefusingProvider(
      (accepted) => accepted === 0 ? readPixel() : finished(),
      (request) => carriesToolImage(request)
        ? new ModelProviderHttpError(`Model provider ${MODEL} failed: 400 {"error":{"message":"request refused"}}`, 400)
        : undefined
    );
    const published: ModelStreamEvent[] = [];
    const output = await runtimeFor(provider).run(agent, { input: "Read pixel.png.", onModelStreamEvent: (event) => { published.push(event); } });

    expect(output.content).toBe("Finished.");
    expect(provider.requests).toHaveLength(3);
    expect(carriesToolImage(provider.requests[2]!)).toBe(false);
    expect(toolText(provider.requests[2]!)).toContain(NOTE);
    expect(degraded()).toEqual([expect.objectContaining({ status: 400, replaced: 1 })]);
    // The refused stream recorded its own failure, once; the runtime adds no second one for a streamed call.
    expect(trace.events.filter((event) => event.kind === "model.stream.failed")).toHaveLength(1);
    // Each answer streamed once: the refused call streamed nothing, and the retry's answer is not repeated.
    // Exactly two text deltas in order: "Reading." (8) from the accepted first call and "Finished." (9) from the
    // stripped retry; the refused call streamed nothing and no answer was published twice.
    expect(streamedTextLengths()).toEqual(["Reading.".length, "Finished.".length]);
    const publishedTexts = published.filter((event) => event.kind === "model.stream.delta").map((event) => JSON.stringify(event.content ?? ""));
    expect(publishedTexts.filter((text) => text.includes("Finished.")).length).toBeLessThanOrEqual(1);
    expect(publishedTexts.filter((text) => text.includes("Reading.")).length).toBeLessThanOrEqual(1);
  });

  it("(h) a stream interrupted first has no HTTP status: no degrade, and the run fails with that error", async () => {
    const provider = new StreamingRefusingProvider(
      (accepted) => accepted === 0 ? readPixel() : finished(),
      (request) => carriesToolImage(request)
        ? Object.assign(new ModelStreamInterruptedError(MODEL, "test.stream", "completed"),
          { cause: new ModelProviderHttpError(`Model provider ${MODEL} failed: 400 {"error":{"message":"request refused"}}`, 400) })
        : undefined
    );
    await expect(runtimeFor(provider, { modelRetry: false }).run(agent, { input: "Read pixel.png." })).rejects.toThrow(/stream ended before completed/);
    expect(provider.requests).toHaveLength(2);
    expect(degraded()).toEqual([]);
  });
});

describe("a media refusal on the one-key gateway", () => {
  // The runtime keeps the gateway's replay veto for the degrade: only a generic (no-code) 400 the gateway marks
  // undispatched may be sent again. A coded refusal (a 402, 413 or 415, or a coded 400) carries replayForbidden, and a
  // dispatched or unknown one may have been billed: those fail the run with no degrade and no second request.
  const vetoes: Array<[string, number, () => OneKeyGatewayEvidence]> = [
    ["a coded 402", 402, () => ({ dispatched: false, replayForbidden: true })],
    ["a gateway 413", 413, () => ({ dispatched: false, replayForbidden: true })],
    ["a coded 400", 400, () => ({ dispatched: false, replayForbidden: true })],
    ["a dispatched 400", 400, () => ({ dispatched: true })],
    ["a 400 of unknown dispatch", 400, () => ({ dispatched: "unknown" })]
  ];
  it.each(vetoes)("(g) %s vetoes the degrade: the run fails and nothing is sent again", async (_name, status, evidence) => {
    const provider = new RefusingProvider(
      (accepted) => accepted === 0 ? readPixel() : finished(),
      (request) => carriesToolImage(request) ? status : undefined,
      undefined,
      evidence
    );
    await expect(runtimeFor(provider).run(agent, { input: "Read pixel.png." })).rejects.toThrow(new RegExp(String(status)));
    expect(provider.requests).toHaveLength(2);
    expect(degraded()).toEqual([]);
  });

  it("(g) a generic 400 the gateway marks undispatched degrades as on any provider", async () => {
    const provider = new RefusingProvider(
      (accepted) => accepted === 0 ? readPixel() : finished(),
      (request) => carriesToolImage(request) ? 400 : undefined,
      undefined,
      () => ({ dispatched: false, replayForbidden: true, contextRefit: "http400-authoritative-false" })
    );
    const output = await runtimeFor(provider).run(agent, { input: "Read pixel.png." });
    expect(output.content).toBe("Finished.");
    expect(provider.requests).toHaveLength(3);
    expect(carriesToolImage(provider.requests[2]!)).toBe(false);
    expect(degraded()).toEqual([expect.objectContaining({ status: 400, replaced: 1 })]);
  });
});

describe("a media refusal after the context-overflow guard cut the run", () => {
  /**
   * The guard knows the run's messages by their objects and their order. The degrade rewrites tool messages in the
   * transcript as new objects; each takes the old one's place for the guard, so what it cut stays cut the same way:
   * the dropped turns stay dropped (no tool result without its call) and a receipted result keeps its receipt.
   */
  const RECEIPT = /^\[Result removed to fit the context window: /;
  const WRITE_BODY = "drafted paragraph ".repeat(24_000 / 18);
  const snap = defineTool({
    name: "snap",
    description: "Capture a screen.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
    annotations: { readOnly: true, resultMedia: ["image"] },
    async execute(input: { name: string }, context) {
      context.emitMedia?.([{ type: "image", mimeType: "image/png", data: png.toString("base64") }]);
      return `${input.name}: ${"caption ".repeat(250)}`;
    }
  });
  const write = defineTool({
    name: "write",
    description: "Write a file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false
    },
    execute: async (input: { path: string; content: string }) => ({ written: input.path })
  });
  const snapCall = (id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name: "snap", arguments: { name: id } }] });
  const writeCall = (id: string, content = WRITE_BODY): ModelResponse =>
    ({ content: "", toolCalls: [{ id, name: "write", arguments: { path: `notes/${id}.md`, content } }] });
  // img-a, four large writes, img-b, a large write (the guard cuts here: img-a's turn is dropped, img-b receipted),
  // img-c (refused), then after the degrade one small write and the answer.
  const script: Array<() => ModelResponse> = [
    () => snapCall("img-a"), () => writeCall("w0"), () => writeCall("w1"), () => writeCall("w2"), () => writeCall("w3"),
    () => snapCall("img-b"), () => writeCall("w4"), () => snapCall("img-c"), () => writeCall("w5", "done"), finished, finished
  ];
  const carriesImageOf = (request: ModelRequest, id: string): boolean =>
    toolMessages(request).some((message) => message.toolCallId === id && Array.isArray(message.content) && message.content.some((part) => part.type === "image"));
  /** Tool results whose call is not in an earlier assistant message of the same request: a provider refuses these. */
  const orphans = (request: ModelRequest): string[] => {
    const called = new Set<string>();
    const out: string[] = [];
    for (const message of request.messages) {
      for (const call of message.toolCalls ?? []) called.add(call.id);
      if (message.role === "tool" && message.toolCallId !== undefined && !called.has(message.toolCallId)) out.push(message.toolCallId);
    }
    return out;
  };
  const textOf = (message: Message | undefined): string =>
    message === undefined ? "" : typeof message.content === "string" ? message.content : JSON.stringify(message.content);

  it("(f) the dropped turns stay dropped, with no orphaned tool result, and the receipt survives", async () => {
    const provider = new RefusingProvider(
      (accepted) => script[accepted]!(),
      (request) => carriesImageOf(request, "img-c") ? 400 : undefined,
      { contextTokens: { value: 40_000, source: "builtin" } }
    );
    const tools = new ToolRegistry().register(snap).register(write);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, maxTurns: 30, trace });
    const output = await runtime.run({
      id: "media-after-cut-agent", name: "Media after cut", instructions: "Do the task with your tools.", model: MODEL,
      modalities: ["text", "image"], tools: ["snap", "write"], sandbox: { mode: "none" }
    }, { input: "Capture the screens and write the notes." });

    expect(output.content).toBe("Finished.");
    // Preconditions: the guard dropped img-a's turn and receipted img-b before img-c was refused.
    const kinds = trace.events.map((event) => event.kind);
    const cutAt = trace.events.findIndex((event) => event.kind === "model.context_overflow.trimmed" && Number((event.data as Record<string, unknown>).dropped) > 0);
    expect(cutAt).toBeGreaterThanOrEqual(0);
    expect(cutAt).toBeLessThan(kinds.indexOf("model.tool_result_media.degraded"));
    const refusedAt = provider.requests.findIndex((request) => carriesImageOf(request, "img-c"));
    const refused = provider.requests[refusedAt]!;
    expect(toolMessages(refused).map((message) => message.toolCallId)).not.toContain("img-a");
    expect(textOf(toolMessages(refused).find((message) => message.toolCallId === "img-b"))).toMatch(RECEIPT);
    expect(degraded()).toEqual([expect.objectContaining({ status: 400, replaced: 1 })]);

    // The retry and the turn after it: the same cut, no orphaned tool result, img-b still a receipt, no image sent.
    const after = provider.requests.slice(refusedAt + 1);
    expect(after).toHaveLength(3);
    for (const request of after) {
      expect(orphans(request)).toEqual([]);
      expect(toolMessages(request).map((message) => message.toolCallId)).not.toContain("img-a");
      expect(textOf(toolMessages(request).find((message) => message.toolCallId === "img-b"))).toMatch(RECEIPT);
      expect(request.messages.some((message) => textOf(message).startsWith("[EARLIER IN THIS TASK]"))).toBe(true);
      expect(carriesToolImage(request)).toBe(false);
      expect(toolText(request)).toContain(NOTE);
    }
  });
});
