import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  OneKeyGatewayOutcomeUnknownError,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  planContextCompaction,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelUsage,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import {
  effectiveCompactionSettings,
  mergeOverlayLayers,
  validateModelRegistryOverlay,
} from "../connect/model-registry-overlay.js";
import {
  COMPACT_FORK_EARLIER_END,
  COMPACT_FORK_EARLIER_HEADER,
  COMPACT_FORK_HEADER,
  compactionCacheFork,
  firstHeldMessage,
  planCompactionFork,
  type CompactionForkInput,
} from "./compaction-fork.js";
import { CHAT_TOOL_SURFACE_AGENT_ID } from "./deferred-tools-provider.js";
import type { ChatToolSurface } from "./tool-surface.js";
import { createChatWorkflowRuntimeProvider } from "./workflow-runtime-provider.js";

const SUMMARY =
  "The user is building Lantern, which ships Friday. The demo needs a dark theme; the build is pending review.";
const PROMPT = "Summarize the conversation so far.\nOutput ONLY the summary.";
const CACHED: ModelUsage = { inputTokens: 40, outputTokens: 5, cacheReadInputTokens: 1200 };
const UNCACHED: ModelUsage = { inputTokens: 40, outputTokens: 5 };

const text = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
const isFork = (request: ModelRequest): boolean => {
  const last = request.messages.at(-1);
  return last !== undefined && last.role === "user" && text(last).startsWith(COMPACT_FORK_HEADER);
};
const summaryOf = (outcome: Awaited<ReturnType<typeof compactionCacheFork>>) =>
  outcome.kind === "summary" ? outcome.response : undefined;

// ---------- wire level: the fork's prefix is the session's last request ----------

function anthropicReply(
  n: number,
  body: { messages: { role: string; content: unknown }[] },
  forkReply: () => unknown,
): unknown {
  const last = body.messages.at(-1);
  const lastText = JSON.stringify(last?.content ?? "");
  if (lastText.includes(COMPACT_FORK_HEADER.slice(1, 20))) return forkReply();
  const toolTurn =
    Array.isArray(last?.content) &&
    (last!.content as { type?: string }[]).some((part) => part.type === "tool_result");
  return {
    id: `msg_${n}`,
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    stop_reason: toolTurn ? "end_turn" : "tool_use",
    content: toolTurn
      ? [{ type: "text", text: `Reply ${n}: Lantern ships Friday.` }]
      : [
          {
            type: "tool_use",
            id: `toolu_${n}`,
            name: "notes_lookup",
            input: { query: `turn ${n}` },
          },
        ],
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 0,
    },
  };
}

async function anthropicSession(forkReply: () => unknown) {
  const bodies: { messages: { role: string; content: unknown }[]; [key: string]: unknown }[] = [];
  const fetch = async (_input: unknown, init: { body?: unknown } = {}) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const reply = anthropicReply(bodies.length, body, forkReply);
    return reply instanceof Response ? reply : Response.json(reply);
  };
  const vendor = new AnthropicMessagesProvider({
    id: "anthropic-fork",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => "placeholder",
    fetch,
  } as ConstructorParameters<typeof AnthropicMessagesProvider>[0]);
  const provider = createChatWorkflowRuntimeProvider(vendor);
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      name: "notes_lookup",
      description: "Reads project notes.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
      execute: async ({ query }) =>
        JSON.stringify({ query, notes: ["Lantern ships Friday", "dark theme"] }),
    }),
  );
  const registry = new ProviderRegistry().register(provider);
  const runtime = new OmegaRuntime({
    providers: registry,
    tools,
    trace: new InMemoryTraceSink(),
    autoTracing: false,
    streaming: "off",
  });
  const agent = {
    id: "fork-session",
    name: "Fork session",
    instructions: "You are a careful project assistant.",
    model: provider.id,
    tools: ["notes_lookup"],
    sandbox: { mode: "none" as const },
  };
  let history: Message[] = [];
  for (const input of [
    "My project is Lantern. Look up the notes.",
    "When does it ship? Check again.",
    "List the notes about the theme.",
  ]) {
    const out = await runtime.run(agent, {
      input,
      history,
      sessionId: "fork-session",
      userId: "fork-user",
      currentDate: "2026-01-15",
    });
    history = out.messages.filter((m, i) => !(i === 0 && m.role === "system"));
  }
  return { bodies, history, agent, dispatchProvider: registry.get(provider.id) };
}

const stripCacheControl = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripCacheControl);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "cache_control")
        .map(([key, v]) => [key, stripCacheControl(v)]),
    );
  }
  return value;
};

describe("compaction cache fork: wire prefix", () => {
  it("resends the session's last request byte for byte, then the reply and one summary message", async () => {
    const summaryReply = () => ({
      id: "msg_fork",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      stop_reason: "end_turn",
      content: [{ type: "text", text: SUMMARY }],
      usage: {
        input_tokens: 30,
        output_tokens: 20,
        cache_read_input_tokens: 1500,
        cache_creation_input_tokens: 0,
      },
    });
    const session = await anthropicSession(summaryReply);
    const sessionBodies = session.bodies.length;
    const plan = planContextCompaction(session.history, {
      maxTokens: 0,
      keepRecent: 2,
      force: true,
    });
    const outcome = await compactionCacheFork({
      dispatchProvider: session.dispatchProvider,
      agentId: session.agent.id,
      snapshot: session.history,
      plan,
      prompt: PROMPT,
      window: 200_000,
      maxOutputTokens: 1024,
      stream: false,
    });
    expect(summaryOf(outcome)?.content).toBe(SUMMARY);
    // The last request held the whole history, so nothing is rendered after it.
    expect(outcome.kind === "summary" && outcome.renderedMessages).toBe(0);
    expect(session.bodies.length).toBe(sessionBodies + 1);
    const last = stripCacheControl(session.bodies[sessionBodies - 1]) as Record<string, unknown> & {
      messages: unknown[];
    };
    const fork = stripCacheControl(session.bodies[sessionBodies]) as Record<string, unknown> & {
      messages: unknown[];
    };
    // Every field but messages and the output cap (not part of the cached prefix) is identical,
    // and the session's messages are the fork's prefix.
    const { messages: lastMessages, max_tokens: lastMax, ...lastRest } = last;
    const { messages: forkMessages, max_tokens: forkMax, ...forkRest } = fork;
    expect(JSON.stringify(forkRest)).toBe(JSON.stringify(lastRest));
    expect(forkMax).toBe(Math.min(Number(lastMax), 1024));
    expect(JSON.stringify(forkMessages.slice(0, lastMessages.length))).toBe(
      JSON.stringify(lastMessages),
    );
    expect(forkMessages.length).toBe(lastMessages.length + 2);
    expect(JSON.stringify(forkMessages.at(-1))).toContain("Conversation summary request");
    expect(JSON.stringify(forkMessages.at(-1))).not.toContain(COMPACT_FORK_EARLIER_HEADER);
  });

  it("reports a failure when the provider rejects the fork as too long", async () => {
    const tooLong = () =>
      Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "prompt is too long: 210000 tokens > 200000 maximum",
          },
        },
        { status: 400 },
      );
    const session = await anthropicSession(tooLong);
    const plan = planContextCompaction(session.history, {
      maxTokens: 0,
      keepRecent: 2,
      force: true,
    });
    const outcome = await compactionCacheFork({
      dispatchProvider: session.dispatchProvider,
      agentId: session.agent.id,
      snapshot: session.history,
      plan,
      prompt: PROMPT,
      window: 200_000,
      stream: false,
    });
    expect(outcome.kind).toBe("failed");
  });
});

describe("compaction cache fork: beneath the chat tool surface", () => {
  it("extends the request the vendor received, tools loaded by the last turn included", async () => {
    const vendor = new ScriptedProvider(CACHED, { content: SUMMARY, usage: CACHED });
    const surface: ChatToolSurface = {
      mode: "core",
      deferred: new Set(["extract_pdf"]),
      reason: "test",
    };
    const provider = createChatWorkflowRuntimeProvider(vendor, surface);
    const schema = { type: "object" as const, properties: {} };
    const history: Message[] = [
      { role: "user", content: "My project is Lantern and it ships Friday." },
      { role: "assistant", content: "Noted: Lantern ships Friday." },
      { role: "user", content: "Read report.pdf and give me the totals." },
    ];
    await provider.generate({
      agent: {
        id: CHAT_TOOL_SURFACE_AGENT_ID,
        name: "Omega",
        instructions: "Be brief.",
        model: provider.id,
      },
      messages: history,
      tools: [
        { name: "read_file", description: "Reads a file.", inputSchema: schema },
        { name: "extract_pdf", description: "Extracts PDF text.", inputSchema: schema },
      ],
      modalities: ["text"],
    });
    const sent = vendor.requests.at(-1)!;
    // The last turn's PDF mention loaded the deferred tool for that request.
    expect(sent.tools.map((tool) => tool.name)).toEqual(["read_file", "extract_pdf"]);
    const snapshot: Message[] = [
      ...history,
      { role: "assistant", content: "Lantern ships Friday." },
    ];
    const outcome = await compactionCacheFork({
      dispatchProvider: provider,
      agentId: CHAT_TOOL_SURFACE_AGENT_ID,
      snapshot,
      plan: planContextCompaction(snapshot, { maxTokens: 0, keepRecent: 2, force: true }),
      prompt: PROMPT,
      window: 100_000,
      stream: false,
    });
    expect(summaryOf(outcome)?.content).toBe(SUMMARY);
    const fork = vendor.requests.at(-1)!;
    expect(isFork(fork)).toBe(true);
    expect(fork.tools).toEqual(sent.tools);
    expect(fork.messages.slice(0, sent.messages.length)).toEqual(sent.messages);
    expect(fork.messages).toHaveLength(sent.messages.length + 2);
  });
});

// ---------- reply handling and route gating ----------

class ScriptedProvider implements ModelProvider {
  readonly id = "fork-fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(
    private readonly sessionUsage: ModelUsage,
    private readonly forkReply: ModelResponse,
  ) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return isFork(request)
      ? this.forkReply
      : { content: "Lantern ships Friday.", usage: this.sessionUsage };
  }
}

const NOTES_TOOL = {
  name: "notes_lookup",
  description: "Reads project notes.",
  inputSchema: { type: "object" as const, properties: {} },
};

const SESSION_AGENT = { id: "fork-session", name: "Fork session", instructions: "Be brief." };

/**
 * One answered session request. `sent` is what the working view put in it (all of `history` unless
 * given), so a test can leave out the oldest messages the way the chat's view window does.
 */
async function primed(
  sessionUsage: ModelUsage,
  forkReply: ModelResponse,
  history: Message[] = [
    { role: "user", content: "My project is Lantern and it ships Friday." },
    { role: "assistant", content: "Noted: Lantern ships Friday." },
    { role: "user", content: "When does Lantern ship?" },
  ],
  sent: Message[] = history,
  keepRecent = 2,
) {
  const vendor = new ScriptedProvider(sessionUsage, forkReply);
  const provider = createChatWorkflowRuntimeProvider(vendor);
  const request: ModelRequest = {
    agent: { ...SESSION_AGENT, model: provider.id },
    messages: sent,
    tools: [NOTES_TOOL],
    modalities: ["text"],
  };
  const reply = await provider.generate(request);
  const snapshot: Message[] = [...history, { role: "assistant", content: reply.content }];
  const input: CompactionForkInput = {
    dispatchProvider: provider,
    agentId: SESSION_AGENT.id,
    snapshot,
    plan: planContextCompaction(snapshot, { maxTokens: 0, keepRecent, force: true }),
    prompt: PROMPT,
    window: 100_000,
    stream: false,
  };
  return { vendor, input };
}

describe("compaction cache fork: replies and routes", () => {
  it("drops tool calls from the reply and reports it unusable when no summary text remains", async () => {
    const forkUsage: ModelUsage = { inputTokens: 5, outputTokens: 9, cacheReadInputTokens: 800 };
    const { vendor, input } = await primed(CACHED, {
      content: "",
      toolCalls: [{ id: "c1", name: "notes_lookup", arguments: { query: "x" } }],
      usage: forkUsage,
    });
    const outcome = await compactionCacheFork(input);
    expect(outcome.kind).toBe("unusable");
    // The reply is returned so its usage still counts toward the session's spend.
    expect(outcome.kind === "unusable" && outcome.response.usage).toEqual(forkUsage);
    expect(vendor.requests.filter(isFork)).toHaveLength(1);
  });

  it("keeps text beside a tool call only when it is long enough to be a summary, not a preamble", async () => {
    const short = await primed(CACHED, {
      content: "Let me check the notes first.",
      toolCalls: [{ id: "c1", name: "notes_lookup", arguments: {} }],
      usage: CACHED,
    });
    expect((await compactionCacheFork(short.input)).kind).toBe("unusable");
    const long =
      `${SUMMARY} ${"Open task: review the demo build before Friday. ".repeat(5)}`.trim();
    const kept = await primed(CACHED, {
      content: long,
      toolCalls: [{ id: "c1", name: "notes_lookup", arguments: {} }],
      usage: CACHED,
    });
    const response = summaryOf(await compactionCacheFork(kept.input));
    expect(response?.content).toBe(long);
    expect(response?.toolCalls).toBeUndefined();
    expect(response?.usage).toEqual(CACHED);
  });

  it("skips the fork on a route that reported no cache use, or when turned off", async () => {
    const uncached = await primed(UNCACHED, { content: SUMMARY, usage: UNCACHED });
    expect(planCompactionFork(uncached.input)).toEqual({ skipped: "no-cache-use" });
    expect(await compactionCacheFork(uncached.input)).toEqual({
      kind: "skipped",
      reason: "no-cache-use",
    });
    expect(uncached.vendor.requests.filter(isFork)).toHaveLength(0);
    const off = await primed(CACHED, { content: SUMMARY, usage: CACHED });
    expect(await compactionCacheFork({ ...off.input, enabled: false })).toEqual({
      kind: "skipped",
      reason: "disabled",
    });
    expect(off.vendor.requests.filter(isFork)).toHaveLength(0);
  });

  it("reports a fork failure the shared gate allows, and surfaces one it forbids", async () => {
    const allowed = await primed(CACHED, { content: SUMMARY, usage: CACHED });
    const generateAllowed = allowed.vendor.generate.bind(allowed.vendor);
    allowed.vendor.generate = async (request) => {
      if (isFork(request)) throw new Error("refused before sending");
      return generateAllowed(request);
    };
    expect((await compactionCacheFork(allowed.input)).kind).toBe("failed");
    const forbidden = await primed(CACHED, { content: SUMMARY, usage: CACHED });
    const generateForbidden = forbidden.vendor.generate.bind(forbidden.vendor);
    forbidden.vendor.generate = async (request) => {
      if (isFork(request)) throw new OneKeyGatewayOutcomeUnknownError();
      return generateForbidden(request);
    };
    await expect(compactionCacheFork(forbidden.input)).rejects.toBeInstanceOf(
      OneKeyGatewayOutcomeUnknownError,
    );
  });

  it("keeps the session's exchange when helper agents answer after it", async () => {
    const { vendor, input } = await primed(CACHED, { content: SUMMARY, usage: CACHED });
    const top = input.dispatchProvider;
    const helper = (id: string, tools: (typeof NOTES_TOOL)[]): ModelRequest => ({
      agent: { id, name: id, instructions: "Check.", model: top.id },
      messages: [{ role: "user", content: `check ${id}` }],
      tools,
      modalities: ["text"],
    });
    // Tool-less helpers are not recorded; agents with tools are, up to the newest eight.
    for (const id of ["verifier", "monitor", "title", "facts", "forage", "forge"]) {
      await top.generate(helper(id, []));
    }
    for (const id of ["sub-a", "sub-b", "sub-c", "sub-d", "sub-e", "sub-f", "sub-g"]) {
      await top.generate(helper(id, [NOTES_TOOL]));
    }
    expect("request" in planCompactionFork(input)).toBe(true);
    expect((await compactionCacheFork(input)).kind).toBe("summary");
    expect(vendor.requests.filter(isFork)).toHaveLength(1);
  });

  it("does not fork when the history moved on past the recorded reply", async () => {
    const { vendor, input } = await primed(CACHED, { content: SUMMARY, usage: CACHED });
    const moved = {
      ...input,
      snapshot: [
        ...input.snapshot,
        { role: "user" as const, content: "one more" },
        { role: "assistant" as const, content: "ok" },
      ],
    };
    expect(await compactionCacheFork(moved)).toEqual({
      kind: "skipped",
      reason: "history-moved-on",
    });
    expect(vendor.requests.filter(isFork)).toHaveLength(0);
  });
});

// ---------- earlier messages the session's working view left out ----------

const LONG_HISTORY: Message[] = [
  { role: "user", content: "Project Lantern: the release is planned for Thursday." },
  { role: "assistant", content: "Noted: Lantern releases Thursday." },
  { role: "user", content: "ok" },
  { role: "assistant", content: "Anything else about the release?" },
  { role: "user", content: "Move the release to Friday; Thursday is a holiday." },
  { role: "assistant", content: "Updated: Lantern releases Friday." },
  { role: "user", content: "ok" },
  { role: "assistant", content: "I will keep Friday." },
  { role: "user", content: "Which day is the release?" },
];

describe("compaction cache fork: earlier messages the request left out", () => {
  it("renders the left-out oldest messages in order after the cached prefix", async () => {
    // The view dropped the first four messages and put a digest of them in their place.
    const digest: Message = {
      role: "user",
      content: "[Earlier context left out of this view] It held 4 messages.\n- ok",
      metadata: { omegaDroppedActionsDigest: true },
    };
    const sent = [digest, ...LONG_HISTORY.slice(4)];
    const { vendor, input } = await primed(
      CACHED,
      { content: SUMMARY, usage: CACHED },
      LONG_HISTORY,
      sent,
    );
    const outcome = await compactionCacheFork(input);
    expect(outcome.kind).toBe("summary");
    // "ok" at index 2 recurs later and in the digest, but it was left out, so it is rendered too.
    expect(outcome.kind === "summary" && outcome.renderedMessages).toBe(4);
    const fork = vendor.requests.at(-1)!;
    const session = vendor.requests.at(-2)!;
    expect(fork.messages.slice(0, session.messages.length)).toEqual(session.messages);
    const asked = text(fork.messages.at(-1)!);
    expect(asked.startsWith(COMPACT_FORK_HEADER)).toBe(true);
    const block = asked.slice(
      asked.indexOf(COMPACT_FORK_EARLIER_HEADER),
      asked.indexOf(COMPACT_FORK_EARLIER_END),
    );
    expect(block).toContain("the release is planned for Thursday");
    expect(block.indexOf("planned for Thursday")).toBeLessThan(block.indexOf("Anything else"));
    expect(block).not.toContain("Move the release to Friday");
    expect(asked).toContain("came BEFORE the first message of the conversation above");
    expect(asked.indexOf(COMPACT_FORK_EARLIER_END)).toBeLessThan(asked.indexOf(PROMPT));
  });

  it("matches from the end, so a short message that recurs later is not taken as held", () => {
    const request: ModelRequest = {
      agent: { ...SESSION_AGENT, model: "m" },
      messages: LONG_HISTORY.slice(3),
      tools: [],
      modalities: ["text"],
    };
    expect(firstHeldMessage(request, LONG_HISTORY)).toBe(3);
    expect(firstHeldMessage({ ...request, messages: LONG_HISTORY }, LONG_HISTORY)).toBe(0);
    expect(firstHeldMessage({ ...request, messages: [] }, LONG_HISTORY)).toBe(LONG_HISTORY.length);
  });

  it("carries an earlier summary at the head of the history on a second fold", async () => {
    const earlierSummary: Message = {
      role: "user",
      content:
        '[Earlier conversation summary]\n"Lantern is a desktop app; the team is three people."',
      metadata: { omegaSyntheticTurn: "compact-summary" },
    };
    const history = [earlierSummary, ...LONG_HISTORY];
    const sent = [earlierSummary, ...LONG_HISTORY.slice(4)];
    const { vendor, input } = await primed(
      CACHED,
      { content: SUMMARY, usage: CACHED },
      history,
      sent,
    );
    const outcome = await compactionCacheFork(input);
    expect(outcome.kind === "summary" && outcome.renderedMessages).toBe(5);
    const asked = text(vendor.requests.at(-1)!.messages.at(-1)!);
    expect(asked).toContain("desktop app");
    expect(asked).toContain("planned for Thursday");
  });

  it("skips the fork when a left-out message is one the fold keeps", async () => {
    // Keeping 8 of the 10 messages puts the left-out fourth message in the kept span.
    const { vendor, input } = await primed(
      CACHED,
      { content: SUMMARY, usage: CACHED },
      LONG_HISTORY,
      LONG_HISTORY.slice(4),
      8,
    );
    expect(await compactionCacheFork(input)).toEqual({
      kind: "skipped",
      reason: "earlier-messages-not-folded",
    });
    expect(vendor.requests.filter(isFork)).toHaveLength(0);
  });

  it("skips the fork when the prefix and the rendered messages do not fit the window", async () => {
    const { input } = await primed(
      CACHED,
      { content: SUMMARY, usage: CACHED },
      LONG_HISTORY,
      LONG_HISTORY.slice(4),
    );
    expect(planCompactionFork({ ...input, window: 4_200, maxOutputTokens: 4_096 })).toEqual({
      skipped: "over-window",
    });
  });

  it("sizes the prefix by the input the route reported when it is above the estimate", async () => {
    // The route counted 95,000 tokens for a request the estimate puts at a few hundred.
    const counted: ModelUsage = {
      inputTokens: 95_000,
      outputTokens: 5,
      cacheReadInputTokens: 94_000,
    };
    const { input } = await primed(counted, { content: SUMMARY, usage: CACHED });
    expect(
      "request" in planCompactionFork({ ...input, window: 200_000, maxOutputTokens: 4_096 }),
    ).toBe(true);
    expect(planCompactionFork({ ...input, window: 98_000, maxOutputTokens: 4_096 })).toEqual({
      skipped: "over-window",
    });
  });
});

describe("compaction cache fork: opt-out setting", () => {
  it("reads cacheFork from the compaction settings and refuses a non-boolean", () => {
    const off = validateModelRegistryOverlay({ version: 1, compaction: { cacheFork: false } });
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    const layers = mergeOverlayLayers([{ layer: "global", doc: off.doc }]);
    const registry = { ...layers, files: [], errors: [], projectRoot: tmpdir() };
    expect(effectiveCompactionSettings(undefined, undefined, registry).cacheFork).toBe(false);
    const bad = validateModelRegistryOverlay({ version: 1, compaction: { cacheFork: "no" } });
    expect(bad.ok).toBe(false);
  });
});

// ---------- end to end: the automatic fold in `omega chat` ----------

const ORGANS = new Set([
  "chat-metacognition-monitor",
  "chat-forage-relevance",
  "chat-forge-codegen",
  "chat-model-skeptic-verifier",
  "harness-metacognition",
  "harness-forage-relevance",
  "harness-forge-codegen",
]);

class FoldProvider implements ModelProvider {
  readonly id = "fixture-capture";
  readonly supports = ["text"] as const;
  readonly limits: { inputTokens: { value: number; source: "catalog" } };
  readonly helperRequests: ModelRequest[] = [];
  readonly forkRequests: ModelRequest[] = [];
  readonly turnRequests: ModelRequest[] = [];
  /** How many session turn requests came before each fork. */
  readonly turnsBeforeFork: number[] = [];
  constructor(
    private readonly caches: boolean,
    /** Report input tokens from the request's real size instead of a fixed number. */
    private readonly sized = false,
    window = 64_000,
  ) {
    this.limits = { inputTokens: { value: window, source: "catalog" } };
  }
  private reply(request: ModelRequest): { content: string; usage: ModelUsage } {
    const cache = this.caches ? { cacheReadInputTokens: 30 } : {};
    if (request.agent.id === "chat-model-skeptic-verifier")
      return { content: "VERDICT: CORRECT", usage: { inputTokens: 1, outputTokens: 1 } };
    if (request.agent.id === "chat-compaction") {
      this.helperRequests.push(request);
      return { content: SUMMARY, usage: { inputTokens: 40, outputTokens: 2 } };
    }
    if (isFork(request)) {
      this.forkRequests.push(request);
      this.turnsBeforeFork.push(this.turnRequests.length);
      return { content: SUMMARY, usage: { inputTokens: 40, outputTokens: 2, ...cache } };
    }
    if (ORGANS.has(request.agent.id))
      return { content: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
    this.turnRequests.push(request);
    const user = text(
      request.messages.filter((m) => m.role === "user").at(-1) ?? { role: "user", content: "" },
    );
    // 57,800 of 64,000 input tokens crosses the automatic fold's 90% and leaves the fork room.
    const inputTokens = this.sized
      ? Math.ceil(
          (JSON.stringify(request.messages).length + JSON.stringify(request.tools).length) / 4,
        )
      : user === "amber fold"
        ? 57_800
        : 32;
    return {
      content: `ok: ${user.slice(0, 40)}`,
      usage: { inputTokens, outputTokens: 2, ...cache },
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/** Turns of about 2.2k tokens each; enough of them fill the window past the automatic fold's 90%. */
const FILL_WORDS = 920;

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

describe("compaction cache fork in omega chat", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-compfork-"));
    workspace = path.join(parent, "amber-ws");
    mkdirSync(workspace);
  });
  afterEach(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  async function run(
    caches: boolean,
    lines: readonly string[] = [
      "onyx ".repeat(256).trimEnd(),
      "jade",
      "amber fold",
      "inspect amber",
      "/exit",
    ],
    sized = false,
    window = 64_000,
  ): Promise<{ provider: FoldProvider; out: string }> {
    const provider = new FoldProvider(caches, sized, window);
    const buffer: string[] = [];
    await chatCommand(
      ["--no-tui", "--json", "--model", "fixture-capture", "--session", "amber-fork"],
      {
        stdout: {
          write(value: string) {
            buffer.push(value);
            return true;
          },
        },
        provider,
        isTty: false,
        workspace,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: { OMEGA_HOME: workspace },
        stdin: scripted(lines),
      },
    );
    return { provider, out: buffer.join("") };
  }

  const lastTurnBefore = (provider: FoldProvider, fork: number): ModelRequest =>
    provider.turnRequests[provider.turnsBeforeFork[fork]! - 1]!;

  it("folds through a fork of the session's last request on a caching route", async () => {
    const { provider, out } = await run(true);
    expect(out).toContain('{"autoCompaction":{"kind":"auto-run"');
    expect(provider.helperRequests, out).toHaveLength(0);
    expect(provider.forkRequests, out).toHaveLength(1);
    const fork = provider.forkRequests[0]!;
    const lastTurn = provider.turnRequests
      .filter(
        (request) =>
          text(request.messages.filter((m) => m.role === "user").at(-1)!) === "amber fold",
      )
      .at(-1)!;
    expect(fork.agent.id).toBe(lastTurn.agent.id);
    expect(fork.tools).toEqual(lastTurn.tools);
    expect(fork.toolChoice).toEqual(lastTurn.toolChoice);
    expect(fork.messages.slice(0, lastTurn.messages.length)).toEqual(lastTurn.messages);
    // The fork's usage is the fold's summary usage.
    expect(out).toContain('"summaryUsage":{"inputTokens":40');
    // The summary lands as it does from the helper request.
    const after = provider.turnRequests.at(-1)!;
    expect(
      after.messages.some(
        (m) =>
          text(m).startsWith("[Earlier conversation summary") &&
          text(m).includes(JSON.stringify(SUMMARY)),
      ),
      out,
    ).toBe(true);
  }, 60_000);

  it("forks at a real 90% fill, carrying the turns the working view left out, on each fold", async () => {
    // Long turns fill the 64k window for real (usage follows request size) and cross 90% twice.
    // Before each automatic fold the runtime's working view has dropped the oldest turns, so the
    // last request lacks them; the fork carries them after its cached prefix.
    const filler = (turn: number) => `turn ${turn}: ${"amber ".repeat(FILL_WORDS).trimEnd()}`;
    const turns = Array.from({ length: 40 }, (_, turn) => filler(turn + 1));
    const { provider, out } = await run(true, [...turns, "/exit"], true);
    expect(out.match(/\{"autoCompaction":\{"kind":"auto-run"/g), out).toHaveLength(2);
    expect(provider.helperRequests, out).toHaveLength(0);
    expect(provider.forkRequests, out).toHaveLength(2);
    const [first, second] = provider.forkRequests as [ModelRequest, ModelRequest];
    const lastTurn = lastTurnBefore(provider, 0);
    expect(second.messages.slice(0, lastTurnBefore(provider, 1).messages.length)).toEqual(
      lastTurnBefore(provider, 1).messages,
    );
    expect(first.messages.slice(0, lastTurn.messages.length)).toEqual(lastTurn.messages);
    // The view really dropped turn 1, and the fork carries it, before the summary prompt.
    expect(lastTurn.messages.some((m) => text(m).startsWith("turn 1: "))).toBe(false);
    const asked = text(first.messages.at(-1)!);
    expect(asked).toContain(COMPACT_FORK_EARLIER_HEADER);
    expect(asked).toContain("turn 1: amber");
    expect(asked.indexOf("turn 1: amber")).toBeLessThan(asked.indexOf(COMPACT_FORK_EARLIER_END));
    expect(asked.indexOf(COMPACT_FORK_EARLIER_END)).toBeLessThan(asked.indexOf("Summarize"));
    // The second fold carries the first fold's summary with the turns its view left out.
    const askedAgain = text(second.messages.at(-1)!);
    const earlier = askedAgain.slice(0, askedAgain.indexOf(COMPACT_FORK_EARLIER_END));
    expect(earlier).toContain("Earlier conversation summary");
    expect(earlier).toContain(JSON.stringify(SUMMARY).slice(1, 40));
  }, 120_000);

  it("keeps the helper request on a route that reports no cache use", async () => {
    const { provider, out } = await run(false);
    expect(out).toContain('{"autoCompaction":{"kind":"auto-run"');
    expect(provider.forkRequests, out).toHaveLength(0);
    expect(provider.helperRequests, out).toHaveLength(1);
  }, 60_000);
});
