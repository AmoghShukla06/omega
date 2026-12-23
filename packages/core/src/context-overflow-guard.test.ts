import { describe, expect, it } from "vitest";

import { ContextOverflowGuard, restoredRunStart, type ContextOverflowRequest } from "./context-overflow-guard.js";
import { contextOverflowRejection } from "./context-overflow-rejection.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { requestLimitRefusal } from "./request-size-limit.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import type { JsonObject, Message } from "./types.js";

/** The refusal exactly as LAB glm5-audit bankruptcy's metrics.json recorded it (2026-10-19). */
const LAB_REFUSAL =
  'Model provider vertex-maas:zai-org/glm-5-maas failed: 400 [{\n  "error": {\n    "code": 400,\n    "message": "The input (202767 tokens) is longer than the model\'s context length (202752 tokens).",\n    "status": "INVALID_ARGUMENT"\n  }\n}\n]';
const RECEIPT = /^\[Result removed to fit the context window: /;

describe("contextOverflowRejection", () => {
  it("reads the window and the refused input from the LAB refusal (SGLang on Vertex AI model-as-a-service)", () => {
    expect(contextOverflowRejection(new ModelProviderHttpError(LAB_REFUSAL, 400))).toEqual({ limitTokens: 202_752, inputTokens: 202_767 });
  });

  it("reads Anthropic's and OpenAI's refusals as the troubleshooting page records them", () => {
    const anthropic =
      'Model provider anthropic:claude-sonnet-4-6 failed: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 215402 tokens > 200000 maximum"}}';
    const openai =
      'Model provider openai:gpt-4o-mini failed: 400 {"error":{"message":"This model\'s maximum context length is 128000 tokens.","type":"invalid_request_error","param":"input","code":"context_length_exceeded"}}';
    expect(contextOverflowRejection(new ModelProviderHttpError(anthropic, 400))).toEqual({ limitTokens: 200_000, inputTokens: 215_402 });
    expect(contextOverflowRejection(new ModelProviderHttpError(openai, 400))).toEqual({ limitTokens: 128_000 });
  });

  it("reads nothing from an error that states no window", () => {
    const throttled = 'Model provider bedrock:x failed: 429 ThrottlingException {"message":"Too many tokens, please wait."}';
    expect(contextOverflowRejection(new ModelProviderHttpError(throttled, 429))).toBeUndefined();
    expect(contextOverflowRejection(new Error('Model provider x failed: 400 {"error":{"code":"context_length_exceeded"}}'))).toBeUndefined();
    expect(contextOverflowRejection(undefined)).toBeUndefined();
  });

  it("recognizes generic context-length refusals without a stated window", () => {
    expect(requestLimitRefusal(new ModelProviderHttpError("input is too long for this model", 400))).toEqual({ cause: "context_length", status: 400 });
    expect(requestLimitRefusal(new ModelProviderHttpError("context window exceeded", 400))).toEqual({ cause: "context_length", status: 400 });
  });
});

/**
 * A run's transcript as the runtime keeps it: one array of message objects that only grows. A system prompt, the
 * history, the run's input, then read turns whose results are `chars` characters each.
 */
class Run {
  readonly transcript: Message[];
  start: number;
  private turns = 0;

  constructor(history: readonly Message[] = [], private readonly id: (turn: number) => string = (turn) => `c${turn}`) {
    this.transcript = [{ role: "system", content: "Do the task with your tools." }, ...history, { role: "user", content: "Read every document." }];
    this.start = this.transcript.length;
  }

  read(turns: number, chars = 8_000): this {
    for (let n = 0; n < turns; n += 1, this.turns += 1) {
      const id = this.id(this.turns);
      this.transcript.push({ role: "assistant", content: "", toolCalls: [{ id, name: "read", arguments: { path: `docs/${this.turns}.txt` } }] });
      this.transcript.push({ role: "tool", name: "read", toolCallId: id, content: `${this.turns}:${"x".repeat(chars)}` });
    }
    return this;
  }

  request(limits: ModelLimits | undefined, messages: readonly Message[] = this.transcript): ContextOverflowRequest {
    return { providerId: "route", limits, messages, tools: [], run: { transcript: this.transcript, start: this.start } };
  }
}

const window = (contextTokens: number, extra: Partial<ModelLimits> = {}): ModelLimits => ({
  contextTokens: { value: contextTokens, source: "catalog" },
  ...extra
});

const receiptsIn = (messages: readonly Message[]): string[] =>
  messages.filter((m) => m.role === "tool" && typeof m.content === "string" && RECEIPT.test(m.content)).map((m) => String(m.content));

/** The messages with every tool call id replaced: two runs that differ only in their ids compare equal. */
const withoutIds = (messages: readonly Message[]): unknown =>
  JSON.parse(JSON.stringify(messages, (key, value: unknown) => (key === "id" || key === "toolCallId" ? "id" : value)));

describe("ContextOverflowGuard", () => {
  it("sends the request's own messages when no window is known, however long the request", () => {
    const run = new Run().read(60);
    const fit = new ContextOverflowGuard().fit(run.request(undefined));
    expect(fit.messages).toBe(run.transcript);
    expect(fit.trim).toBeUndefined();
  });

  it("sends the request's own messages while they fit the budget", () => {
    const run = new Run().read(10); // about 20,000 estimated tokens
    const fit = new ContextOverflowGuard().fit(run.request(window(202_752)));
    expect(fit.messages).toBe(run.transcript);
    expect(fit.trim).toBeUndefined();
  });

  it("budgets a context window less room for the answer, and an input limit as it is", () => {
    const run = new Run().read(120); // about 240,000 estimated tokens
    expect(new ContextOverflowGuard().fit(run.request(window(202_752))).trim).toMatchObject({
      limitSource: "contextTokens",
      budgetTokens: 170_752,
      fits: true
    });
    expect(new ContextOverflowGuard().fit(run.request(window(202_752, { outputTokens: { value: 8_192, source: "catalog" } }))).trim)
      .toMatchObject({ budgetTokens: 194_560 });
    expect(new ContextOverflowGuard().fit(run.request({ inputTokens: { value: 200_000, source: "builtin" } })).trim).toMatchObject({
      limitSource: "inputTokens",
      budgetTokens: 200_000
    });
  });

  it("ignores a window too small to be one, rather than cutting everything", () => {
    const run = new Run().read(5);
    expect(new ContextOverflowGuard().fit(run.request(window(500))).messages).toBe(run.transcript);
  });

  it("sends a request it cannot measure as built, rather than failing the run", () => {
    const payload: Record<string, unknown> = {};
    payload.self = payload;
    const run = new Run().read(120);
    run.transcript.push({ role: "user", content: [{ type: "event", name: "tick", payload: payload as JsonObject }] });
    const fit = new ContextOverflowGuard().fit(run.request(window(202_752)));
    expect(fit.messages).toBe(run.transcript);
    expect(fit.trim).toBeUndefined();
  });

  it("keeps the newest turn's results and the input whole, even when nothing else can be cut", () => {
    const run = new Run().read(1, 800_000);
    const fit = new ContextOverflowGuard().fit(run.request(window(32_000)));
    expect(fit.messages).toBe(run.transcript);
    expect(fit.trim).toBeUndefined();
  });

  it("never cuts the system prompt, the history or the input: on a run's first turn it cuts nothing", () => {
    // A session follow-up: the history holds an earlier run's tool work, more than the whole budget.
    const history: Message[] = [{ role: "user", content: "Read the h documents." }];
    for (let h = 0; h < 8; h += 1) {
      history.push({ role: "assistant", content: "", toolCalls: [{ id: `h${h}`, name: "read", arguments: { path: `h/${h}.txt` } }] });
      history.push({ role: "tool", name: "read", toolCallId: `h${h}`, content: `h${h}:${"x".repeat(8_000)}` });
    }
    history.push({ role: "assistant", content: "Read them all." });
    const run = new Run(history);
    const guard = new ContextOverflowGuard();
    const first = guard.fit(run.request(window(16_000))); // budget 12,000; the history alone is about 16,000
    expect(first.messages).toBe(run.transcript);
    expect(first.trim).toBeUndefined();

    // Later turns: everything the run did before its newest turn is cut, which is still not enough. The history stays.
    run.read(4);
    const later = guard.fit(run.request(window(16_000)));
    expect(later.trim).toMatchObject({ receipted: 3, dropped: 6, fits: false });
    expect(later.messages.slice(0, history.length + 2)).toEqual(run.transcript.slice(0, history.length + 2));
    expect(String(later.messages[history.length + 2]!.content)).toMatch(/^\[EARLIER IN THIS TASK\]/);
    expect(later.messages.slice(history.length + 3)).toEqual(run.transcript.slice(-2));
  });

  it("tells calls with the same id apart by their place in the transcript, and re-sends the same receipts", () => {
    // A route that omits call ids gets `tool_0` for every turn's call (ChatCompletionStreamState.toolCalls()).
    const unique = new Run();
    const repeating = new Run([], () => "tool_0");
    const [uniqueGuard, repeatingGuard] = [new ContextOverflowGuard(), new ContextOverflowGuard()];
    let previous: readonly Message[] | undefined;
    for (let turn = 0; turn < 24; turn += 1) {
      unique.read(1);
      repeating.read(1);
      const expected = uniqueGuard.fit(unique.request(window(40_000)));
      const fit = repeatingGuard.fit(repeating.request(window(40_000)));
      expect(withoutIds(fit.messages)).toEqual(withoutIds(expected.messages));
      expect(fit.trim).toEqual(expected.trim);
      if (fit.trim === undefined && previous !== undefined) expect(fit.messages.slice(0, previous.length)).toEqual(previous);
      if (fit.trim !== undefined) expect(fit.trim.receiptedTotal).toBe(receiptsIn(fit.messages).length);
      previous = [...fit.messages];
    }
    const receipts = receiptsIn(previous!);
    expect(receipts.length).toBeGreaterThan(4);
    receipts.forEach((receipt, n) => expect(receipt).toContain(`read docs/${n}.txt → ok`));
  });

  it("names the call ids of the results each cut removes, once, from receipts and from dropped turns", () => {
    const run = new Run().read(16);
    const guard = new ContextOverflowGuard();
    const first = guard.fit(run.request(window(40_000)));
    expect(first.removedToolCallIds).toEqual(["c0", "c1", "c2", "c3", "c4"]);
    run.read(1);
    expect(guard.fit(run.request(window(40_000))).removedToolCallIds).toBeUndefined();

    // Calls whose size is in their arguments cannot be receipted: their turns are dropped, and their results named.
    const writes = new Run();
    for (let n = 0; n < 12; n += 1) {
      writes.transcript.push({ role: "assistant", content: "", toolCalls: [{ id: `w${n}`, name: "write", arguments: { path: `notes/${n}.md`, content: "y".repeat(8_000) } }] });
      writes.transcript.push({ role: "tool", name: "write", toolCallId: `w${n}`, content: '{"ok":true}' });
    }
    const dropped = new ContextOverflowGuard().fit(writes.request(window(24_000)));
    expect(dropped.trim).toMatchObject({ receipted: 0, dropped: 12 });
    expect(dropped.removedToolCallIds).toEqual(["w0", "w1", "w2", "w3", "w4", "w5"]);
    // The digest stands right after the input, and the first turn kept is a whole one.
    expect(dropped.messages[writes.start]).toMatchObject({ role: "user", content: expect.stringMatching(/^\[EARLIER IN THIS TASK\]/) });
    expect(dropped.messages[writes.start + 1]).toMatchObject({ role: "assistant", toolCalls: [{ id: "w6" }] });
  });

  for (const inHistory of [true, false]) {
    it(`drops whole turns the same way on every turn when a host hook adds the same message object to each turn${inHistory ? ", one the history holds too" : ""}`, () => {
      const reminder: Message = { role: "user", content: "Keep the notes short." };
      const run = new Run(inHistory ? [reminder, { role: "assistant", content: "Noted." }] : []);
      const turn = (n: number): void => {
        run.transcript.push({ role: "assistant", content: "", toolCalls: [{ id: `w${n}`, name: "write", arguments: { path: `notes/${n}.md`, content: "y".repeat(8_000) } }] });
        run.transcript.push({ role: "tool", name: "write", toolCallId: `w${n}`, content: '{"ok":true}' }, reminder);
      };
      for (let n = 0; n < 12; n += 1) turn(n);
      const guard = new ContextOverflowGuard();
      const first = guard.fit(run.request(window(24_000)));
      expect(first.trim?.dropped).toBeGreaterThan(0);
      expect(first.messages.slice(0, run.start)).toEqual(run.transcript.slice(0, run.start));
      expect(String(first.messages[run.start]!.content)).toMatch(/^\[EARLIER IN THIS TASK\]/);
      expect(first.messages[run.start + 1]).toMatchObject({ role: "assistant" });
      // The next turns fit again: each request is the one before it and the new turn, the dropped part unchanged.
      let previous = first.messages;
      for (let n = 12; n < 14; n += 1) {
        turn(n);
        const next = guard.fit(run.request(window(24_000)));
        expect(next.trim).toBeUndefined();
        expect(next.messages.slice(0, previous.length)).toEqual(previous);
        expect(next.messages.length).toBe(previous.length + 3);
        previous = next.messages;
      }
    });
  }

  it("keeps the turns a transcript rewrite kept as the run's own, and leaves the rewrite's new messages alone", () => {
    const run = new Run().read(16);
    const guard = new ContextOverflowGuard();
    const cut = guard.fit(run.request(window(40_000)));
    expect(cut.removedToolCallIds).toEqual(["c0", "c1", "c2", "c3", "c4"]);
    const receipts = cut.messages.filter((m) => m.toolCallId === "c3" || m.toolCallId === "c4");
    // A compaction: a new anchor and summary, then the turns from c3 on as the same objects; the run's own work
    // now starts after the rewrite.
    const kept = run.transcript.slice(run.start + 6);
    const summary: Message = { role: "user", content: `[PROGRESS SUMMARY] ${"z".repeat(4_000)}` };
    run.transcript.length = 0;
    run.transcript.push({ role: "system", content: "Do the task with your tools." }, summary, ...kept);
    run.start = run.transcript.length;
    run.read(8);
    const after = guard.fit(run.request(window(40_000)));
    expect(after.messages.slice(0, 2)).toEqual([{ role: "system", content: "Do the task with your tools." }, summary]);
    expect(after.messages.filter((m) => m.toolCallId === "c3" || m.toolCallId === "c4")).toEqual(receipts);
    expect(receiptsIn(receipts)).toHaveLength(2);
    expect(after.trim?.receipted).toBeGreaterThan(0);
    expect(after.removedToolCallIds?.[0]).toBe("c5");
  });

  it("keeps a message rewritten in place (carry) where it was: its receipt stays, and the dropped turns stay whole", () => {
    const rewrite = (run: Run, guard: ContextOverflowGuard, id: string): void => {
      const index = run.transcript.findIndex((m) => m.role === "tool" && m.toolCallId === id);
      const before = run.transcript[index]!;
      const after: Message = { ...before };
      run.transcript[index] = after;
      guard.carry(before, after);
    };
    const reads = new Run().read(16);
    const guard = new ContextOverflowGuard();
    const cut = guard.fit(reads.request(window(40_000)));
    expect(cut.removedToolCallIds).toEqual(["c0", "c1", "c2", "c3", "c4"]);
    rewrite(reads, guard, "c3");
    reads.read(1);
    const next = guard.fit(reads.request(window(40_000)));
    expect(next.trim).toBeUndefined();
    expect(next.messages.slice(0, cut.messages.length)).toEqual(cut.messages);

    const writes = new Run();
    for (let n = 0; n < 12; n += 1) {
      writes.transcript.push({ role: "assistant", content: "", toolCalls: [{ id: `w${n}`, name: "write", arguments: { path: `notes/${n}.md`, content: "y".repeat(8_000) } }] });
      writes.transcript.push({ role: "tool", name: "write", toolCallId: `w${n}`, content: '{"ok":true}' });
    }
    const dropper = new ContextOverflowGuard();
    const dropped = dropper.fit(writes.request(window(24_000)));
    expect(dropped.trim?.dropped).toBe(12);
    // A result inside the dropped turns is rewritten: without carry it would read as the run's newest message and
    // end the dropped part at itself, sending w0's result without its call.
    rewrite(writes, dropper, "w0");
    const again = dropper.fit(writes.request(window(24_000)));
    expect(again.trim).toBeUndefined();
    expect(again.messages).toEqual(dropped.messages);
    expect(again.messages[writes.start + 1]).toMatchObject({ role: "assistant", toolCalls: [{ id: "w6" }] });
  });

  it("cuts sooner once the provider counts more tokens than the estimate, and never later when it counts fewer", () => {
    const calibrated = new Run().read(14); // about 28,000 estimated tokens, under a 40,000-token window's 30,000 budget
    const guard = new ContextOverflowGuard();
    expect(guard.fit(calibrated.request(window(40_000))).trim).toBeUndefined();
    guard.observeUsage(56_000);
    expect(guard.fit(calibrated.request(window(40_000))).trim).toMatchObject({ fits: true });

    const undercounted = new Run().read(14);
    const second = new ContextOverflowGuard();
    second.fit(undercounted.request(window(40_000)));
    second.observeUsage(1_000);
    expect(second.fit(undercounted.read(2).request(window(40_000))).trim).toMatchObject({ fits: true });
  });

  it("refits an unstated context refusal to a smaller request", () => {
    const run = new Run().read(20);
    const guard = new ContextOverflowGuard();
    const request = run.request(undefined);
    expect(guard.fit(request).messages).toBe(run.transcript);
    const refit = guard.refitAfterRejection(new ModelProviderHttpError("input is too long for this model", 400), request);
    expect(refit?.trim).toMatchObject({ cause: "context_length", fits: true, receipted: expect.any(Number) });
    expect(refit?.messages).not.toEqual(run.transcript);
  });

  it("refits after a refusal only when it states a window and the cut request fits it", () => {
    const run = new Run().read(110);
    const guard = new ContextOverflowGuard();
    expect(guard.fit(run.request(undefined)).messages).toBe(run.transcript);
    expect(guard.refitAfterRejection(new Error("Model provider route failed: 500 upstream error"), run.request(undefined))).toBeUndefined();
    const refit = guard.refitAfterRejection(new ModelProviderHttpError(LAB_REFUSAL, 400), run.request(undefined));
    expect(refit?.trim).toMatchObject({ limitTokens: 202_752, limitSource: "provider_rejection", budgetTokens: 170_752, fits: true });
    // The window is kept for the route: the next request is cut before it is sent.
    run.read(2);
    const next = guard.fit(run.request(undefined));
    expect(next.messages).toHaveLength(run.transcript.length);
    expect(receiptsIn(next.messages).length).toBeGreaterThan(0);
  });
});

describe("restoredRunStart", () => {
  it("starts a restored transcript's own messages after the last user message the runtime did not add", () => {
    const transcript: Message[] = [
      { role: "system", content: "s" },
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
      { role: "user", content: "the task" },
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "read", arguments: {} }] },
      { role: "tool", toolCallId: "a", content: "ok" },
      { role: "assistant", content: "draft" },
      { role: "user", content: "[COMPLETION CONTRACT] write the file", metadata: { runtimeContinuation: "completion_contract" } }
    ];
    expect(restoredRunStart(transcript)).toBe(4);
    // Restored without its metadata, the continuation reads as the caller's: the start moves later, never earlier.
    expect(restoredRunStart(transcript.map(({ metadata: _metadata, ...m }) => m))).toBe(8);
    expect(restoredRunStart([{ role: "system", content: "s" }])).toBe(1);
  });
});
