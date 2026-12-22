/**
 * What a turn is counted at, for every provider wire, however the turn ends: `/cost`, its dollars and the
 * `--max-budget-usd` cap all equal the usage the vendor reported for the calls it answered, each call once.
 *
 * The real provider classes read a scripted vendor stream, so each wire's own usage fields are parsed as in production.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createProviderFromModel, InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { restoreChatUsageAccounting } from "../session-controls.js";
import type { ChatHardBudgetController } from "../hard-budget.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const caps = vi.hoisted(() => ({ made: [] as { spentUsd: () => number }[] }));
vi.mock("../hard-budget.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hard-budget.js")>();
  return {
    ...actual,
    createChatHardBudgetController: (
      input: Parameters<typeof actual.createChatHardBudgetController>[0],
    ): ChatHardBudgetController => {
      const made = actual.createChatHardBudgetController(input);
      caps.made.push(made);
      return made;
    },
  };
});

/** One call's usage as `/cost` counts it (`output` is the visible part) and its list price in dollars. */
interface Billed {
  readonly input: number;
  readonly output: number;
  readonly usd: number;
}
interface Wire {
  readonly name: string;
  readonly model: string;
  /**
   * The vendor's own usage object for call `n`, and what it amounts to. `atStart` is what a vendor that counts the
   * prompt in its first event has reported by then; the others report nothing until the reply ends.
   */
  readonly usage: (n: number) => {
    readonly wire: Record<string, unknown>;
    readonly billed: Billed;
    readonly atStart?: Billed;
  };
  readonly events: (reply: WireReply, usage: Record<string, unknown>) => readonly string[];
  /** The same reply to a request that did not ask for a stream. */
  readonly whole: (text: string, usage: Record<string, unknown>) => Record<string, unknown>;
  /** What happens to a reply whose stream is cut, and whether it can have reported its usage by then. */
  readonly cut: "fails" | "sent again" | "sent again after usage" | "always sent again after usage";
}
interface WireReply {
  readonly text: string;
  readonly tool?: "file_read" | "file_write";
}
/** What the vendor does with one request of the chat's own: answer it, leave it open, cut its stream or refuse it. */
type Step =
  | "tool"
  | "edit"
  | "text"
  | "hang"
  | "half-then-hang"
  | "start-then-cut"
  | "usage-then-cut"
  | "refuse";

const data = (value: unknown, event?: string): string =>
  `${event === undefined ? "" : `event: ${event}\n`}data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const TOOL_INPUT = {
  file_read: JSON.stringify({ path: "note.txt" }),
  file_write: JSON.stringify({ path: "new.txt", content: "a new line\n" }),
} as const;
let callId = 0;

function anthropicEvents(reply: WireReply, usage: Record<string, unknown>): string[] {
  const e = (type: string, rest: Record<string, unknown>): string => data({ type, ...rest }, type);
  const { output_tokens: outputTokens, ...prompt } = usage;
  const block =
    reply.tool !== undefined
      ? [
          e("content_block_start", {
            index: 0,
            content_block: {
              type: "tool_use",
              id: `toolu_${++callId}`,
              name: reply.tool,
              input: {},
            },
          }),
          e("content_block_delta", {
            index: 0,
            delta: { type: "input_json_delta", partial_json: TOOL_INPUT[reply.tool] },
          }),
        ]
      : [
          e("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
          e("content_block_delta", { index: 0, delta: { type: "text_delta", text: reply.text } }),
        ];
  return [
    e("message_start", {
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...prompt, output_tokens: 1 },
      },
    }),
    ...block,
    e("content_block_stop", { index: 0 }),
    e("message_delta", {
      delta: {
        stop_reason: reply.tool !== undefined ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: outputTokens },
    }),
    e("message_stop", {}),
  ];
}

function chatEvents(reply: WireReply, usage: Record<string, unknown>): string[] {
  const chunk = (choices: unknown[], rest: Record<string, unknown> = {}): string =>
    data({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices, ...rest });
  return [
    chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]),
    reply.tool !== undefined
      ? chunk([
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: `call_${++callId}`,
                  type: "function",
                  function: { name: reply.tool, arguments: TOOL_INPUT[reply.tool] },
                },
              ],
            },
            finish_reason: null,
          },
        ])
      : chunk([{ index: 0, delta: { content: reply.text }, finish_reason: null }]),
    chunk([
      { index: 0, delta: {}, finish_reason: reply.tool !== undefined ? "tool_calls" : "stop" },
    ]),
    chunk([], { usage }),
    data("[DONE]"),
  ];
}

function responsesEvents(reply: WireReply, usage: Record<string, unknown>): string[] {
  const item =
    reply.tool !== undefined
      ? {
          type: "function_call",
          id: "fc_1",
          call_id: `call_${++callId}`,
          name: reply.tool,
          arguments: TOOL_INPUT[reply.tool],
          status: "completed",
        }
      : {
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply.text, annotations: [] }],
        };
  const response = {
    id: "resp_1",
    object: "response",
    created_at: 1,
    model: "m",
    status: "completed",
    output: [item],
    usage,
  };
  const e = (type: string, rest: Record<string, unknown>): string => data({ type, ...rest }, type);
  return [
    e("response.created", {
      response: { ...response, status: "in_progress", output: [], usage: null },
    }),
    e("response.output_item.added", {
      output_index: 0,
      item: {
        ...item,
        status: "in_progress",
        ...(reply.tool !== undefined ? { arguments: "" } : { content: [] }),
      },
    }),
    reply.tool !== undefined
      ? e("response.function_call_arguments.delta", {
          item_id: "fc_1",
          output_index: 0,
          delta: TOOL_INPUT[reply.tool],
        })
      : e("response.output_text.delta", {
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: reply.text,
        }),
    e("response.output_item.done", { output_index: 0, item }),
    e("response.completed", { response }),
  ];
}

const anthropicMessage: Wire["whole"] = (text, usage) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "m",
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage,
});
const chatCompletion: Wire["whole"] = (text, usage) => ({
  id: "c1",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
  usage,
});
const responsesMessage: Wire["whole"] = (text, usage) => ({
  id: "resp_1",
  object: "response",
  created_at: 1,
  model: "m",
  status: "completed",
  output: [
    {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    },
  ],
  usage,
});

const million = (tokens: number, rate: number): number => (tokens / 1_000_000) * rate;
const WIRES: readonly Wire[] = [
  {
    name: "Anthropic",
    model: "anthropic:claude-sonnet-4-5",
    usage: (n) => ({
      wire: { input_tokens: 2000 + n, output_tokens: 200 },
      billed: { input: 2000 + n, output: 200, usd: million(2000 + n, 3) + million(200, 15) },
      atStart: { input: 2000 + n, output: 1, usd: million(2000 + n, 3) + million(1, 15) },
    }),
    events: anthropicEvents,
    whole: anthropicMessage,
    cut: "fails",
  },
  {
    name: "Anthropic, a model that gets no vendor tools",
    model: "anthropic:claude-sonnet-4-20250514",
    usage: (n) => ({
      wire: { input_tokens: 2000 + n, output_tokens: 200 },
      billed: { input: 2000 + n, output: 200, usd: million(2000 + n, 3) + million(200, 15) },
      atStart: { input: 2000 + n, output: 1, usd: million(2000 + n, 3) + million(1, 15) },
    }),
    events: anthropicEvents,
    whole: anthropicMessage,
    cut: "always sent again after usage",
  },
  {
    name: "Anthropic with cache reads and writes",
    model: "anthropic:claude-sonnet-4-5",
    usage: (n) => ({
      wire: {
        input_tokens: 500 + n,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 600,
        cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 200 },
        output_tokens: 200,
      },
      billed: {
        input: 2100 + n,
        output: 200,
        usd:
          million(500 + n, 3) +
          million(1000, 0.3) +
          million(400, 3.75) +
          million(200, 6) +
          million(200, 15),
      },
      atStart: {
        input: 2100 + n,
        output: 1,
        usd:
          million(500 + n, 3) +
          million(1000, 0.3) +
          million(400, 3.75) +
          million(200, 6) +
          million(1, 15),
      },
    }),
    events: anthropicEvents,
    whole: anthropicMessage,
    cut: "fails",
  },
  {
    name: "OpenAI Responses with cache reads and reasoning",
    model: "openai:gpt-5.1",
    usage: (n) => ({
      wire: {
        input_tokens: 2000 + n,
        input_tokens_details: { cached_tokens: 800 },
        output_tokens: 200,
        output_tokens_details: { reasoning_tokens: 150 },
        total_tokens: 2200 + n,
      },
      billed: {
        input: 2000 + n,
        output: 50,
        usd: million(1200 + n, 1.25) + million(800, 0.125) + million(200, 10),
      },
    }),
    events: responsesEvents,
    cut: "sent again",
    whole: responsesMessage,
  },
  {
    name: "Chat Completions",
    model: "deepseek:deepseek-chat",
    usage: (n) => ({
      wire: { prompt_tokens: 2000 + n, completion_tokens: 200, total_tokens: 2200 + n },
      billed: { input: 2000 + n, output: 200, usd: million(2000 + n, 0.28) + million(200, 0.42) },
    }),
    events: chatEvents,
    whole: chatCompletion,
    cut: "sent again after usage",
  },
  {
    name: "Gemini with reasoning",
    model: "gemini:gemini-2.5-flash",
    usage: (n) => ({
      wire: {
        prompt_tokens: 2000 + n,
        completion_tokens: 200,
        completion_tokens_details: { reasoning_tokens: 150 },
        total_tokens: 2200 + n,
      },
      billed: { input: 2000 + n, output: 50, usd: million(2000 + n, 0.3) + million(200, 2.5) },
    }),
    events: chatEvents,
    whole: chatCompletion,
    cut: "sent again after usage",
  },
  {
    name: "OpenRouter with a billed cost",
    model: "openrouter:openai/gpt-4o-mini",
    usage: (n) => ({
      wire: {
        prompt_tokens: 2000 + n,
        prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 100 },
        completion_tokens: 200,
        total_tokens: 2200 + n,
        cost: 0.0009,
        is_byok: false,
      },
      billed: {
        input: 2000 + n,
        output: 200,
        usd: million(1500 + n, 0.15) + million(500, 0.075) + million(200, 0.6),
      },
    }),
    events: chatEvents,
    whole: chatCompletion,
    cut: "sent again after usage",
  },
];

/** A vendor that answers the chat's own requests from `steps`, and keeps what it billed. */
class Vendor {
  readonly billed: Billed[] = [];
  requests = 0;
  /** Requests the chat made for its own checks and summaries. Billed like any other. */
  side = 0;
  open = 0;
  constructor(
    private readonly wire: Wire,
    private readonly steps: Step[],
    private readonly equal = false,
  ) {}
  /** Answers the next requests from `steps`. */
  next(...steps: Step[]): void {
    this.steps.splice(0, this.steps.length, ...Array<Step>(this.requests).fill("text"), ...steps);
  }
  readonly fetch: typeof fetch = async (url, init) => {
    const signal = init?.signal ?? (url instanceof Request ? url.signal : undefined);
    const body =
      typeof init?.body === "string"
        ? init.body
        : url instanceof Request
          ? await url.clone().text()
          : "";
    const request = JSON.parse(body) as { stream?: boolean; tools?: unknown };
    // The chat's own turns and plans offer the file tools; its checks and summaries offer none of them.
    if (!JSON.stringify(request.tools ?? []).includes("file_read")) {
      const { wire, billed } = this.wire.usage(0);
      const text = sideReply(body);
      this.side += 1;
      this.billed.push(billed);
      return request.stream === true
        ? stream(this.wire.events({ text }, wire))
        : Response.json(this.wire.whole(text, wire));
    }
    const step = this.steps[this.requests] ?? this.steps.at(-1)!;
    this.requests += 1;
    if (step === "refuse") {
      return new Response(
        JSON.stringify({ error: { type: "invalid_request_error", message: "bad field" } }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    }
    if (step === "hang") {
      this.open += 1;
      return await new Promise<Response>((_resolve, reject) =>
        onAbort(signal, () => reject(abortError())),
      );
    }
    const { wire, billed, atStart } = this.wire.usage(this.equal ? 0 : this.requests);
    const tool = step === "tool" ? "file_read" : step === "edit" ? "file_write" : undefined;
    const events = this.wire.events(
      {
        text: "Here is the answer you asked for, in one line.",
        ...(tool !== undefined ? { tool } : {}),
      },
      wire,
    );
    if (step === "half-then-hang") {
      if (atStart !== undefined) this.billed.push(atStart);
      return stream(events.slice(0, 3), "hang", signal, () => {
        this.open += 1;
      });
    }
    if (step === "start-then-cut")
      return stream(atStart !== undefined ? [] : events.slice(0, 1), "cut");
    if (step === "usage-then-cut") {
      this.billed.push(atStart ?? billed);
      return stream(atStart !== undefined ? events.slice(0, 1) : events.slice(0, -1), "cut");
    }
    this.billed.push(billed);
    return stream(events);
  };
}

const VERDICT =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';
const TEAM_PLAN = JSON.stringify({
  mode: "society",
  rationale: "Evidence, critique and a recommendation are different deliverables.",
  chainReason: "The critique reads the comparison, so it waits for it.",
  subtasks: [
    {
      id: "subtask-1",
      objective: "Compare burst handling and boundary accuracy at 100 req/min.",
      role: "explore",
      dependsOn: [],
      successCriterion: "Both algorithms are scored",
    },
    {
      id: "subtask-2",
      objective: "Critique the comparison: find a failure case.",
      role: "review",
      dependsOn: ["subtask-1"],
      successCriterion: "One failure case is named",
    },
    {
      id: "subtask-3",
      objective: "Package the recommendation with parameters.",
      role: "package",
      dependsOn: ["subtask-1", "subtask-2"],
      successCriterion: "One algorithm is recommended",
    },
  ],
});
/** What the vendor says to a request that offers no tools: a team's roster or plan, a check after an edit, a summary. */
function sideReply(body: string): string {
  if (body.includes("You staff a small specialist team"))
    return "rate-limit-analyst, api-architect, skeptic";
  return body.includes("task decomposition planner") ? TEAM_PLAN : VERDICT;
}

const abortError = (): Error =>
  Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
function onAbort(signal: AbortSignal | null | undefined, run: () => void): void {
  if (signal?.aborted === true) run();
  else signal?.addEventListener("abort", run, { once: true });
}
function stream(
  events: readonly string[],
  end: "close" | "cut" | "hang" = "close",
  signal?: AbortSignal | null,
  waiting?: () => void,
): Response {
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (next < events.length)
        return controller.enqueue(new TextEncoder().encode(events[next++]!));
      if (end === "close") return controller.close();
      if (end === "cut") {
        return controller.error(
          Object.assign(new TypeError("terminated"), {
            cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
          }),
        );
      }
      waiting?.();
      await new Promise<void>((resolve) =>
        onAbort(signal, () => {
          controller.error(abortError());
          resolve();
        }),
      );
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function collector() {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStatus: (s) => status.push(s),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const started: { controller: ChatTuiController; root: string }[] = [];
afterEach(async () => {
  caps.made.length = 0;
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    for (const dir of [entry.root, `${entry.root}-brain`]) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  }
});

interface ChatOptions {
  readonly equal?: boolean;
  /** `--max-budget-usd`, always on so the cap's own total can be read. */
  readonly cap?: number;
  readonly args?: readonly string[];
  readonly sessionStore?: InMemoryDurableRunStore;
  /** A project directory to open again. */
  readonly root?: string;
}
async function chat(wire: Wire, steps: Step[], options: ChatOptions = {}) {
  const root = options.root ?? (await mkdtemp(path.join(tmpdir(), "omega-tui-turn-usage-")));
  if (options.root === undefined) {
    execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
    await writeFile(path.join(root, "note.txt"), "a note\n");
  }
  const vendor = new Vendor(wire, [...steps], options.equal);
  const c = collector();
  const controller = createLiveTuiController({
    io: {
      provider: createProviderFromModel(wire.model, {
        apiKey: "test-key",
        env: {},
        fetch: vendor.fetch,
      }),
      memory: new InMemoryMemoryStore(),
      workspace: root,
      ...(options.sessionStore !== undefined ? { sessionStore: options.sessionStore } : {}),
    },
    args: [
      "--model",
      wire.model,
      "--no-society-auto",
      "--brain-dir",
      `${root}-brain`,
      "--max-budget-usd",
      String(options.cap ?? 50),
      ...(options.args ?? []),
    ],
    workspaceRoot: root,
  });
  c.handlers.onApproval = (request) => {
    controller.resolveApproval(request.id, "once");
  };
  started.push({ controller, root });
  await controller.start(c.handlers);
  /** Waits until the vendor gets no request and the chat prints nothing for a moment. */
  const quiet = async (): Promise<void> => {
    let seen = -1;
    await vi.waitFor(
      () => {
        const now = vendor.requests + vendor.side + c.messages.length;
        const stable = now === seen;
        seen = now;
        expect(stable).toBe(true);
      },
      { timeout: 20_000, interval: 300 },
    );
  };
  /** Sends `text`, stops it once the vendor holds a reply open when `stop` is set, and waits for its end. */
  const turn = async (text: string, stop = false): Promise<void> => {
    const from = c.status.length;
    const held = vendor.open;
    controller.submit(text);
    if (stop) {
      await vi.waitFor(() => expect(vendor.open).toBe(held + 1), { timeout: 30_000 });
      await controller.interrupt();
    } else {
      await vi.waitFor(
        () => expect(c.status.slice(from).some((s) => s.settledTurn === true)).toBe(true),
        { timeout: 30_000 },
      );
    }
    await quiet();
  };
  const read = async (command: string, marker: string): Promise<Record<string, unknown>> => {
    const from = c.messages.length;
    controller.dispatchSlash!(command);
    let found: Record<string, unknown> | undefined;
    await vi.waitFor(
      () => {
        const text = c.messages
          .slice(from)
          .map((m) => m.text)
          .find((t) => t.includes(marker));
        expect(text).toBeDefined();
        found = JSON.parse(text!.slice(text!.indexOf("{"), text!.lastIndexOf("}") + 1)) as Record<
          string,
          unknown
        >;
      },
      { timeout: 10_000 },
    );
    return found!;
  };
  /** `/cost`, and the cap's own total. */
  const counted = async () => {
    const cost = (await read("/cost --json", "omega-chat-cost")).cost as {
      inputTokens: number;
      outputTokens: number;
      usd?: number;
    };
    return {
      input: cost.inputTokens,
      output: cost.outputTokens,
      usd: cost.usd ?? 0,
      cap: Number(caps.made.at(-1)!.spentUsd().toFixed(8)),
    };
  };
  return { controller, vendor, c, root, quiet, turn, read, counted };
}

/** `/cost` and the cap both show what the vendor billed. */
async function expectBilled(t: Awaited<ReturnType<typeof chat>>): Promise<void> {
  const billed = sum(t.vendor.billed);
  const counted = await t.counted();
  expect({ input: counted.input, output: counted.output }).toEqual({
    input: billed.input,
    output: billed.output,
  });
  expect(counted.cap).toBeCloseTo(billed.usd, 8);
  expect(counted.usd).toBeCloseTo(billed.usd, 4);
}

const sum = (calls: readonly Billed[]): Billed =>
  calls.reduce(
    (all, call) => ({
      input: all.input + call.input,
      output: all.output + call.output,
      usd: all.usd + call.usd,
    }),
    { input: 0, output: 0, usd: 0 },
  );

interface Case {
  readonly name: string;
  readonly steps: Step[];
  readonly stop?: boolean;
  readonly equal?: boolean;
  /** Requests answered in full. */
  readonly answered: number;
}
const CASES: readonly Case[] = [
  { name: "a finished turn", steps: ["tool", "text"], answered: 2 },
  { name: "Esc before the first token", steps: ["hang"], stop: true, answered: 0 },
  {
    name: "Esc in the middle of the first reply",
    steps: ["half-then-hang"],
    stop: true,
    answered: 0,
  },
  {
    name: "Esc in the middle, after a tool call",
    steps: ["tool", "half-then-hang"],
    stop: true,
    answered: 1,
  },
  { name: "a failure after a tool call", steps: ["tool", "refuse"], answered: 1 },
  { name: "two equal calls", steps: ["tool", "text"], equal: true, answered: 2 },
  {
    name: "two equal calls, then Esc",
    steps: ["tool", "tool", "hang"],
    equal: true,
    stop: true,
    answered: 2,
  },
];
const RESENT: readonly Case[] = [
  { name: "a retry after a cut stream", steps: ["start-then-cut", "text"], answered: 1 },
  {
    name: "a retry after a cut stream, then Esc",
    steps: ["start-then-cut", "tool", "half-then-hang"],
    stop: true,
    answered: 1,
  },
];
const RESENT_AFTER_USAGE: Case = {
  name: "a retry after a stream that reported usage and was cut",
  steps: ["usage-then-cut", "tool", "text"],
  answered: 3,
};
const RESENT_AFTER_USAGE_THEN_ESC: Case = {
  name: "a retry after a stream that reported usage and was cut, then Esc",
  steps: ["usage-then-cut", "tool", "half-then-hang"],
  stop: true,
  answered: 2,
};
/** The chat offers Claude 4.5 and later their own shell and editor tools, and core sends no request with a vendor's tools again. */
const CUT_AND_FAILED: readonly Case[] = [
  { name: "a stream cut before it reported usage", steps: ["tool", "start-then-cut"], answered: 1 },
  { name: "a stream cut after it reported usage", steps: ["tool", "usage-then-cut"], answered: 2 },
];
const CUTS: Record<Wire["cut"], readonly Case[]> = {
  fails: CUT_AND_FAILED,
  "sent again": RESENT,
  "sent again after usage": [...RESENT, RESENT_AFTER_USAGE, RESENT_AFTER_USAGE_THEN_ESC],
  "always sent again after usage": [RESENT_AFTER_USAGE, RESENT_AFTER_USAGE_THEN_ESC],
};

describe.each(WIRES)("what a turn is counted at: $name", (wire) => {
  const cases: readonly Case[] = [...CASES, ...CUTS[wire.cut]];
  it.each(cases)(
    "$name",
    async ({ steps, stop, equal, answered }) => {
      const t = await chat(wire, steps, equal === undefined ? {} : { equal });
      await t.turn("read note.txt and tell me what it says", stop);
      // A vendor that counts the prompt in its first event has billed a reply that was stopped after it.
      const stopped =
        wire.usage(0).atStart === undefined
          ? 0
          : steps.filter((step) => step === "half-then-hang").length;
      expect(t.vendor.requests).toBe(steps.length);
      expect(t.vendor.billed).toHaveLength(answered + stopped);
      await expectBilled(t);
      const usage = (await t.read("/usage --json", '"calls"')).usage as {
        calls: { lead: { requests: number } };
      };
      expect(usage.calls.lead.requests).toBe(answered + stopped);
    },
    90_000,
  );
});

const ANTHROPIC = WIRES[0]!;
const CHAT = WIRES.find((wire) => wire.name === "Chat Completions")!;

describe.each([ANTHROPIC, CHAT])("calls outside the reply are counted too: $name", (wire) => {
  it("the check after a file edit", async () => {
    const t = await chat(wire, ["edit", "text"]);
    await t.turn("add a line to new.txt");
    expect(t.vendor.side).toBeGreaterThan(0);
    await expectBilled(t);
  }, 90_000);

  it("a summary asked for with /compact", async () => {
    const t = await chat(wire, ["text"]);
    for (const text of ["first", "second", "third"]) await t.turn(`${text} question `.repeat(200));
    const before = t.vendor.billed.length;
    t.controller.dispatchSlash!("/compact --keep 1");
    await vi.waitFor(() => expect(t.vendor.billed.length).toBeGreaterThan(before), {
      timeout: 20_000,
    });
    await t.quiet();
    await expectBilled(t);
  }, 90_000);

  it("a plan asked for with /plan", async () => {
    const t = await chat(wire, ["text"]);
    await t.turn("first question");
    const before = t.vendor.billed.length;
    t.controller.dispatchSlash!("/plan rename the note --draft");
    await vi.waitFor(() => expect(t.vendor.billed.length).toBeGreaterThan(before), {
      timeout: 20_000,
    });
    await t.quiet();
    await expectBilled(t);
  }, 90_000);
});

describe.each(WIRES)("a turn with a team: $name", (wire) => {
  const TASK =
    "Compare token-bucket and sliding-window rate limiting for our API and recommend one.";
  const teamChat = async (steps: Step[], cap?: number) => {
    const t = await chat(wire, steps, { equal: true, ...(cap !== undefined ? { cap } : {}) });
    t.controller.setSocietyMode?.(true);
    return t;
  };

  it("finished", async () => {
    const t = await teamChat(["text"]);
    await t.turn(TASK);
    expect(t.vendor.side + t.vendor.requests).toBeGreaterThanOrEqual(5);
    await expectBilled(t);
  }, 120_000);

  it("Esc while a member is answering", async () => {
    const t = await teamChat(["text", "half-then-hang"]);
    await t.turn(TASK, true);
    expect(t.vendor.requests).toBeGreaterThanOrEqual(2);
    await expectBilled(t);
  }, 120_000);

  it("the cap reached while the team works", async () => {
    const t = await teamChat(["text"], wire.usage(0).billed.usd * 2.5);
    await t.turn(TASK);
    // Three calls pass the cap; the calls already on their way may finish, and none is sent after them.
    expect(t.vendor.billed.length).toBeGreaterThanOrEqual(3);
    await expectBilled(t);
    const sent = t.vendor.side + t.vendor.requests;
    await t.turn("go on");
    expect(t.vendor.side + t.vendor.requests).toBe(sent);
    await expectBilled(t);
  }, 120_000);
});

describe.each([ANTHROPIC, CHAT])("a reached --max-budget-usd: $name", (wire) => {
  it("adds nothing to /cost, the cap or the saved session for the messages it refuses", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const call = wire.usage(0).billed.usd;
    const t = await chat(wire, ["tool"], {
      equal: true,
      cap: call * 1.5,
      sessionStore,
      args: ["--session", "capped"],
    });
    await t.turn("read note.txt and tell me what it says");
    expect(t.vendor.requests).toBe(2);
    await expectBilled(t);
    const counted = await t.counted();
    const saved = async () => {
      const totals = (await sessionStore.list())
        .map(restoreChatUsageAccounting)
        .filter((total) => total !== undefined);
      expect(totals).toHaveLength(1);
      return {
        input: totals[0]!.inputTokens,
        output: totals[0]!.outputTokens,
        usd: totals[0]!.usd,
      };
    };
    for (const text of ["go on", "and now?", "please"]) {
      await t.turn(text);
      expect(t.vendor.requests).toBe(2);
      expect(await t.counted()).toEqual(counted);
      expect(await saved()).toMatchObject({ input: counted.input, output: counted.output });
    }
  }, 120_000);
});

describe("the budgets after an interrupted turn", () => {
  /** 1000 tokens in and 200 out: $0.006 a call at $3 and $15 a million. */
  const wire: Wire = {
    ...ANTHROPIC,
    usage: () => ({
      wire: { input_tokens: 1000, output_tokens: 200 },
      billed: { input: 1000, output: 200, usd: 0.006 },
      atStart: { input: 1000, output: 1, usd: 0.003015 },
    }),
  };

  it("--cost-budget-usd 0.02 gives no warning after $0.012 was spent, and the next message is answered", async () => {
    const t = await chat(wire, ["tool", "tool", "hang"], { args: ["--cost-budget-usd", "0.02"] });
    await t.turn("read note.txt twice", true);
    expect(await t.counted()).toEqual({ input: 2000, output: 400, usd: 0.012, cap: 0.012 });
    t.vendor.next("text");
    await t.turn("go on");
    expect(t.vendor.requests).toBe(4);
    expect(await t.counted()).toEqual({ input: 3000, output: 600, usd: 0.018, cap: 0.018 });
    expect(t.c.messages.map((m) => m.text).join("\n")).not.toMatch(/budget exceeded/i);
  }, 90_000);

  it("--max-budget-usd 0.02 lets the next message through after $0.012 was spent", async () => {
    const t = await chat(wire, ["tool", "tool", "hang"], { cap: 0.02 });
    await t.turn("read note.txt twice", true);
    t.vendor.next("text");
    await t.turn("go on");
    expect(t.vendor.requests).toBe(4);
    expect((await t.counted()).cap).toBeCloseTo(0.018, 8);
  }, 90_000);

  it("--token-budget and --cost-budget-usd warn once passed, and the next message is still answered", async () => {
    const t = await chat(wire, ["text"], {
      args: ["--token-budget", "1500", "--cost-budget-usd", "0.007"],
    });
    for (const text of ["one", "two", "three"]) await t.turn(text);
    expect(t.vendor.requests).toBe(3);
    expect(t.c.messages.map((m) => m.text).join("\n")).toMatch(/budget exceeded/i);
  }, 90_000);
});

describe("a session saved with a total from an earlier version", () => {
  it("opens with that total and adds only what is spent from then on", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const first = await chat(ANTHROPIC, ["text"], {
      equal: true,
      sessionStore,
      args: ["--session", "old"],
    });
    await first.turn("hello");
    await first.controller.shutdown?.();
    const record = (await sessionStore.list()).find(
      (entry) => restoreChatUsageAccounting(entry) !== undefined,
    )!;
    const [key, totals] = Object.entries(record.metadata!).find(
      ([, value]) => value !== null && typeof value === "object" && "billedTotalCostUsd" in value,
    )!;
    // Twice what was billed, as an interrupted turn was once saved.
    const doubled = {
      ...(totals as object),
      inputTokens: 4000,
      outputTokens: 400,
      usd: 0.018,
      billedTotalTokens: 4400,
      billedTotalCostUsd: 0.018,
    };
    await sessionStore.update(record.id, { metadata: { ...record.metadata, [key]: doubled } });

    const again = await chat(ANTHROPIC, ["text"], {
      equal: true,
      sessionStore,
      root: first.root,
      args: ["--session", "old"],
    });
    expect(await again.counted()).toMatchObject({ input: 4000, output: 400, usd: 0.018 });
    await again.turn("hello again");
    expect(await again.counted()).toMatchObject({
      input: 6000,
      output: 600,
      usd: 0.027,
      cap: 0.009,
    });
  }, 90_000);
});
