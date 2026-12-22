// The connection-class backoff (`connectionBackoff`): a re-send that is replay-safe only because the attempt's only
// request was refused at connect, was closed or reset before any response, or was answered and then cut before any
// model output, waits a floor schedule instead of the base backoff:
// - re-send n of a call (n = 0, 1, 2) waits floor_n + random * floor_n / 2, floor_n = 1000 ms * 2 ** n, except that re-send 0 after a socket closed before any response waits random * 50 ms, at most floor_0;
// - each wait is clamped to the caller's `maxDelayMs` and to the remaining `totalRetryBudgetMs`;
// - at most 3 such re-sends per call, inside `maxRetries`, and each one counts against the run's budget;
// - every wait ends on abort, and a re-send that is not sent is not charged;
// - other classes (5xx, 429, the gateway grant) keep the waits they get without the option.
// The shipped wrapping is the one Omega's own clients use.
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCompletionsModel } from "./framework.js";
import { withRefusedRetry } from "./models.js";
import { createRetryingModelProvider, isModelTransportFinal, type ModelRetryInfo, type ModelRetryOptions } from "./model-retry.js";
import { withGatewayErrorResendRun } from "./model-gateway-error-resend.js";
import { withStreamCutResendRun } from "./model-stream-cut-resend.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

type Mode = "stream" | "generate";
type Fault = "refused" | "reset" | "cut" | "503" | "429";

const FLOORS = [1_000, 2_000, 4_000] as const;

const frame = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const okStream = `${frame({ role: "assistant", content: "ok" }, "stop")}data: [DONE]\n\n`;

const answer = (mode: Mode): Response => mode === "stream"
  ? new Response(okStream, { status: 200, headers: { "content-type": "text/event-stream" } })
  : Response.json({ id: "c", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });

/** undici's error for a refused connect: `fetch failed`, cause an Error with code ECONNREFUSED and syscall connect. */
function connectRefused(): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4100"), { code: "ECONNREFUSED", errno: -111, syscall: "connect", address: "127.0.0.1", port: 4100 }) });
}

/** undici's error for a socket the other side closed before any response: `fetch failed`, cause a SocketError. */
function closedBeforeResponse(): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }) });
}

/** A 200 SSE answer whose body fails (`terminated`, cause UND_ERR_SOCKET) after `first`, which may be empty. */
function cutAnswer(first = ""): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) { if (first !== "") controller.enqueue(new TextEncoder().encode(first)); },
    pull(controller) {
      controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }) }));
    }
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const statusAnswer = (status: number): Response =>
  new Response(JSON.stringify({ error: { message: `synthetic ${status}` } }), { status, headers: { "content-type": "application/json" } });

/** A clock the injected sleep moves: a wait of `ms` moves it by `ms`, and nothing else does. */
interface Clock { readonly now: () => number; readonly sleep: (ms: number) => Promise<void> }
function virtualClock(): Clock {
  let now = 0;
  return { now: () => now, sleep: async (ms) => { now += ms; } };
}

/** An endpoint that fails with `fault` while the clock reads less than `forMs`, then answers 200. */
function outage(clock: Clock, mode: Mode, fault: Fault, forMs: number): { fetch: typeof fetch; sent: () => number } {
  let sent = 0;
  const fetchImpl = (async () => {
    sent += 1;
    if (clock.now() >= forMs) return answer(mode);
    if (fault === "refused") throw connectRefused();
    if (fault === "reset") throw closedBeforeResponse();
    if (fault === "cut") return cutAnswer();
    return statusAnswer(Number(fault));
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent };
}

function chat(fetchImpl: typeof fetch): ModelProvider {
  return chatCompletionsModel({ id: "relay-model", baseUrl: "http://127.0.0.1:4100/v1", model: "m", apiKey: "k", strictTools: true, fetch: fetchImpl });
}

const request = (signal?: AbortSignal): ModelRequest => ({ agent: { name: "cb", instructions: "", model: "relay-model" },
  messages: [{ role: "user", content: "hi" }], tools: [], ...(signal !== undefined ? { signal } : {}) }) as unknown as ModelRequest;

interface Log { readonly infos: ModelRetryInfo[]; readonly delays: () => number[]; readonly classes: () => unknown[] }
function newLog(): Log {
  const infos: ModelRetryInfo[] = [];
  return { infos, delays: () => infos.map((info) => info.delayMs), classes: () => infos.map((info) => (info as { connectionClass?: unknown }).connectionClass) };
}

/** The wrapping Omega's own clients use, with the connection-class backoff on, an injected clock and a seeded random. */
function shipped(inner: ModelProvider, clock: Clock, log: Log, random: () => number, extra: Partial<ModelRetryOptions> & Record<string, unknown> = {}): ModelProvider {
  return createRetryingModelProvider(inner, withRefusedRetry({
    totalRetryBudgetMs: 600_000, jitter: "full", resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, connectionBackoff: {},
    sleep: clock.sleep, random, onRetry: (info: ModelRetryInfo) => { log.infos.push(info); }, ...extra
  } as ModelRetryOptions));
}

async function call(provider: ModelProvider, mode: Mode, signal?: AbortSignal): Promise<{ error: unknown; events: ModelStreamEvent[] }> {
  const events: ModelStreamEvent[] = [];
  try {
    if (mode === "generate") await provider.generate(request(signal));
    else for await (const event of provider.stream!(request(signal))) events.push(event);
    return { error: undefined, events };
  } catch (error) {
    return { error, events };
  }
}

/** A call made inside a run's resend counts, as the runtime makes it. */
async function callInRun(run: object, provider: ModelProvider, mode: Mode, signal?: AbortSignal): Promise<{ error: unknown; events: ModelStreamEvent[] }> {
  if (mode === "generate") return withGatewayErrorResendRun(run, () => call(provider, mode, signal));
  const events: ModelStreamEvent[] = [];
  try {
    for await (const event of withStreamCutResendRun(run, () => provider.stream!(request(signal)))) events.push(event);
    return { error: undefined, events };
  } catch (error) {
    return { error, events };
  }
}

/** A seeded random: the same sequence for every provider built from the same seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const retracted = (events: ModelStreamEvent[]) => events.filter((event) => event.kind === "model.stream.retracted")
  .map((event) => (event as { metadata?: Record<string, unknown> }).metadata ?? {});

afterEach(() => { vi.useRealTimers(); });

describe.each(["stream", "generate"] as const)("connection-class backoff under the shipped wrapping / %s", (mode) => {
  for (const sample of [0, 0.999]) {
    it(`a refused connect for 3 s, then 200: the call succeeds and each wait keeps its floor (random ${sample})`, async () => {
      const clock = virtualClock();
      const wire = outage(clock, mode, "refused", 3_000);
      const log = newLog();
      const { error } = await call(shipped(chat(wire.fetch), clock, log, () => sample), mode);
      expect(error).toBeUndefined();
      expect(log.delays().length).toBeGreaterThan(0);
      log.delays().forEach((delay, n) => {
        expect(delay).toBeGreaterThanOrEqual(FLOORS[n]!);
        expect(delay).toBeLessThanOrEqual(Math.ceil(FLOORS[n]! * 1.5));
      });
      expect(log.classes().every((value) => value === "refused")).toBe(true);
    });
  }

  it("three refusals space out by at least 1 s, 2 s and 4 s", async () => {
    const clock = virtualClock();
    const wire = outage(clock, mode, "refused", 20_000);
    const log = newLog();
    const { error } = await call(shipped(chat(wire.fetch), clock, log, () => 0.5), mode);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(log.delays()).toEqual([1_250, 2_500, 5_000]);
  });

  it("a refusal lasting 20 s ends final after 3 re-sends", async () => {
    const clock = virtualClock();
    const wire = outage(clock, mode, "refused", 20_000);
    const log = newLog();
    const { error } = await call(shipped(chat(wire.fetch), clock, log, () => 0.999), mode);
    expect(error).toBeDefined();
    expect(isModelTransportFinal(error)).toBe(true);
    expect(wire.sent()).toBe(4);
    expect(log.infos).toHaveLength(3);
    const total = log.delays().reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeGreaterThanOrEqual(7_000);
    expect(total).toBeLessThanOrEqual(10_500);
  });

  it("a socket closed before any response for 3 s, then 200: the first re-send goes at once and later waits keep their floor", async () => {
    const clock = virtualClock();
    const wire = outage(clock, mode, "reset", 3_000);
    const log = newLog();
    const { error } = await call(shipped(chat(wire.fetch), clock, log, () => 0), mode);
    expect(error).toBeUndefined();
    expect(log.delays()).toEqual([1, 2_000, 4_000]);
    expect(log.classes()).toEqual(["reset", "reset", "reset"]);
  });

  it("a closed-before-response re-send gets the short first wait and counts within maxRetries", async () => {
    const clock = virtualClock();
    const wire = outage(clock, mode, "reset", 20_000);
    const log = newLog();
    const { error } = await call(shipped(chat(wire.fetch), clock, log, () => 0, { maxRetries: 1 }), mode);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(wire.sent()).toBe(2);
    expect(log.delays()).toEqual([1]);
    expect(log.classes()).toEqual(["reset"]);
  });

  it("a caller's lower maxDelayMs caps the floor", async () => {
    const clock = virtualClock();
    const wire = outage(clock, mode, "refused", 20_000);
    const log = newLog();
    const { error } = await call(shipped(chat(wire.fetch), clock, log, () => 0.999, { maxDelayMs: 700 }), mode);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(log.delays()).toEqual([700, 700, 700]);
  });

  it("the remaining totalRetryBudgetMs caps the floor and is not passed", async () => {
    const clock = virtualClock();
    const wire = outage(clock, mode, "refused", 20_000);
    const log = newLog();
    const { error } = await call(shipped(chat(wire.fetch), clock, log, () => 0, { totalRetryBudgetMs: 1_500 }), mode);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(log.delays()).toEqual([1_000, 500]);
    expect(clock.now()).toBe(1_500);
  });

  it("an abort during a wait ends the call promptly", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let sent = 0;
    const fetchImpl = (async () => { sent += 1; throw connectRefused(); }) as unknown as typeof fetch;
    let waiting!: () => void;
    const waitStarted = new Promise<void>((resolve) => { waiting = resolve; });
    const provider = createRetryingModelProvider(chat(fetchImpl), withRefusedRetry({
      totalRetryBudgetMs: 600_000, jitter: "full", resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, connectionBackoff: {},
      random: () => 0, onRetry: () => waiting()
    } as ModelRetryOptions));
    const pending = call(provider, mode, controller.signal);
    await waitStarted;
    await vi.advanceTimersByTimeAsync(50);
    const abortedAt = Date.now();
    controller.abort(new Error("caller aborted"));
    const { error } = await pending;
    expect(Date.now() - abortedAt).toBeLessThan(5);
    expect((error as Error).message).toBe("caller aborted");
    expect(sent).toBe(1);
  });

  it("a refused connect whose error says replaySafe: false stays final with the option", async () => {
    const clock = virtualClock();
    let sent = 0;
    const fetchImpl = (async () => { sent += 1; const error = connectRefused(); Object.assign(error, { replaySafe: false }); throw error; }) as unknown as typeof fetch;
    const log = newLog();
    const { error } = await call(shipped(chat(fetchImpl), clock, log, () => 0), mode);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(sent).toBe(1);
    expect(log.infos).toEqual([]);
  });

  it("a longer Retry-After on a refused connect is waited out instead of the floor", async () => {
    const clock = virtualClock();
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      if (clock.now() >= 3_000) return answer(mode);
      const error = connectRefused();
      Object.assign(error.cause as object, { retryAfterMs: 2_500 });
      throw error;
    }) as unknown as typeof fetch;
    const log = newLog();
    const { error } = await call(shipped(chat(fetchImpl), clock, log, () => 0), mode);
    expect(error).toBeUndefined();
    expect(log.delays()).toEqual([2_500, 2_500]);
    expect(sent).toBe(3);
  });

  it("re-wrapping a provider built with the option keeps it", async () => {
    const clock = virtualClock();
    const wire = outage(clock, mode, "refused", 3_000);
    const log = newLog();
    const inner = shipped(chat(wire.fetch), clock, newLog(), () => 0);
    const outer = createRetryingModelProvider(inner, { maxRetries: 5, sleep: clock.sleep, random: () => 0, onRetry: (info) => { log.infos.push(info); } });
    const { error } = await call(outer, mode);
    expect(error).toBeUndefined();
    expect(log.delays()).toEqual([1_000, 2_000]);
    expect(log.classes()).toEqual(["refused", "refused"]);
  });

  for (const fault of ["503", "429"] as const) {
    it(`a ${fault} keeps the waits it gets without the option (seeded random)`, async () => {
      const runs = [] as { delays: number[]; classes: unknown[]; sent: number; error: unknown }[];
      for (const flag of [true, false]) {
        const clock = virtualClock();
        const wire = outage(clock, mode, fault, 2_000);
        const log = newLog();
        const provider = shipped(chat(wire.fetch), clock, log, seeded(7), flag ? {} : { connectionBackoff: undefined });
        const { error } = await call(provider, mode);
        runs.push({ delays: log.delays(), classes: log.classes(), sent: wire.sent(), error });
      }
      expect(runs[0]!.delays.length).toBeGreaterThan(0);
      expect(runs[0]!.delays).toEqual(runs[1]!.delays);
      expect(runs[0]!.sent).toBe(runs[1]!.sent);
      expect(runs[0]!.classes.every((value) => value === undefined)).toBe(true);
    });
  }

  it("without the option, the waits follow the base schedule and carry no connection class", async () => {
    for (const fault of ["refused", "reset"] as const) {
      const clock = virtualClock();
      const wire = outage(clock, mode, fault, 20_000);
      const log = newLog();
      const random = seeded(11);
      const expected = seeded(11);
      const { error } = await call(shipped(chat(wire.fetch), clock, log, random, { connectionBackoff: undefined, maxRetries: 3 }), mode);
      expect(isModelTransportFinal(error)).toBe(true);
      expect(log.classes().every((value) => value === undefined)).toBe(true);
      // A refused connect waits between half and all of 500 ms * 2 ** attempt; a closed socket waits random * that cap.
      const base = log.delays().map((_, attempt) => {
        const cap = 500 * 2 ** attempt;
        const sample = expected();
        return Math.max(1, Math.ceil(fault === "refused" ? cap / 2 + sample * (cap / 2) : sample * cap));
      });
      expect(log.delays()).toEqual(base);
      expect(log.delays()).toHaveLength(3);
    }
  });

  it("the run's budget stops a burst of connection-class re-sends", async () => {
    const run = {};
    const results: unknown[] = [];
    let resends = 0;
    for (let index = 0; index < 6; index += 1) {
      const clock = virtualClock();
      const wire = outage(clock, mode, "reset", 1_500);
      const log = newLog();
      const provider = shipped(chat(wire.fetch), clock, log, () => 0);
      const { error } = await callInRun(run, provider, mode);
      resends += log.infos.length;
      results.push(error);
    }
    expect(results.slice(0, 5)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(isModelTransportFinal(results[5])).toBe(true);
    expect(resends).toBe(10);
  });

  it("a re-send that is not sent is not charged against the run's budget", async () => {
    const run = {};
    const controller = new AbortController();
    const first = createRetryingModelProvider(chat((async () => { throw connectRefused(); }) as unknown as typeof fetch), withRefusedRetry({
      totalRetryBudgetMs: 600_000, jitter: "full", resendGatewayErrorRunBudget: 1, connectionBackoff: {}, random: () => 0,
      sleep: () => new Promise<void>(() => undefined), onRetry: () => controller.abort(new Error("caller aborted"))
    } as ModelRetryOptions));
    const aborted = await callInRun(run, first, mode, controller.signal);
    expect((aborted.error as Error).message).toBe("caller aborted");
    const clock = virtualClock();
    const wire = outage(clock, mode, "refused", 200);
    const log = newLog();
    const second = shipped(chat(wire.fetch), clock, log, () => 0, { resendGatewayErrorRunBudget: 1 });
    const { error } = await callInRun(run, second, mode);
    expect(error).toBeUndefined();
    expect(log.classes()).toEqual(["refused"]);
  });
});

describe("connection-class backoff on the stream path", () => {
  it("a stream cut before output for 3 s, then 200: the call succeeds, each wait keeps its floor, and the events carry the class and the wait", async () => {
    const clock = virtualClock();
    const wire = outage(clock, "stream", "cut", 3_000);
    const log = newLog();
    const { error, events } = await call(shipped(chat(wire.fetch), clock, log, () => 0), "stream");
    expect(error).toBeUndefined();
    expect(log.delays()).toEqual([1_000, 2_000]);
    expect(log.classes()).toEqual(["cut", "cut"]);
    const resent = retracted(events).filter((metadata) => metadata.resent_after_cut === true);
    expect(resent.map((metadata) => [metadata.connection_class, metadata.wait_ms])).toEqual([["cut", 1_000], ["cut", 2_000]]);
  });

  it("the retracted event of a refused or closed re-send carries the class and the wait", async () => {
    for (const fault of ["refused", "reset"] as const) {
      const clock = virtualClock();
      const wire = outage(clock, "stream", fault, 1_000);
      const log = newLog();
      const { error, events } = await call(shipped(chat(wire.fetch), clock, log, () => 0), "stream");
      expect(error).toBeUndefined();
      const resent = retracted(events).filter((metadata) => metadata.reason === "gateway_error_resend");
      expect(resent.map((metadata) => [metadata.connection_class, metadata.wait_ms])).toEqual(fault === "reset" ? [[fault, 1], [fault, 2_000]] : [[fault, 1_000]]);
    }
  });

  it("a stream cut after model output is not sent again with the option", async () => {
    const clock = virtualClock();
    let sent = 0;
    const fetchImpl = (async () => { sent += 1; return cutAnswer(frame({ role: "assistant", content: "partial" })); }) as unknown as typeof fetch;
    const log = newLog();
    const { error } = await call(shipped(chat(fetchImpl), clock, log, () => 0), "stream");
    expect(isModelTransportFinal(error)).toBe(true);
    expect(sent).toBe(1);
    expect(log.infos).toEqual([]);
  });

  it("cut, refused and closed re-sends share the per-call cap of 3", async () => {
    const clock = virtualClock();
    const faults: Fault[] = ["cut", "refused", "reset", "cut"];
    let sent = 0;
    const fetchImpl = (async () => {
      const fault = faults[sent];
      sent += 1;
      if (fault === undefined) return answer("stream");
      if (fault === "refused") throw connectRefused();
      if (fault === "reset") throw closedBeforeResponse();
      return cutAnswer();
    }) as unknown as typeof fetch;
    const log = newLog();
    const { error } = await call(shipped(chat(fetchImpl), clock, log, () => 0), "stream");
    expect(isModelTransportFinal(error)).toBe(true);
    expect(sent).toBe(4);
    expect(log.classes()).toEqual(["cut", "refused", "reset"]);
    expect(log.delays()).toEqual([1_000, 2_000, 4_000]);
  });

  it("connectionBackoff.maxResends rides out a 20 s connect-refused reconnect when maxRetries permits", async () => {
    const clock = virtualClock();
    const wire = outage(clock, "stream", "refused", 20_000);
    const log = newLog();
    const provider = shipped(chat(wire.fetch), clock, log, () => 0, {
      maxRetries: 6,
      connectionBackoff: { maxResends: 6 }
    });
    const { error } = await call(provider, "stream");
    expect(error).toBeUndefined();
    expect(log.classes()).toEqual(["refused", "refused", "refused", "refused", "refused"]);
    expect(log.delays()).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
  });

  it("rejects non-positive or non-integer connectionBackoff.maxResends", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        createRetryingModelProvider(chat((async () => answer("stream")) as unknown as typeof fetch), {
          connectionBackoff: { maxResends: bad }
        })
      ).toThrow(TypeError);
    }
  });
});

describe.each(["stream", "generate"] as const)("connection-class backoff: the first re-send after a socket closed before any response / %s", (mode) => {
  for (const sample of [0, 0.5, 0.999]) {
    it(`a socket closed on every send: still 4 sends and a final error, and only the first wait is shortened (random ${sample})`, async () => {
      const runs = [] as { delays: number[]; classes: unknown[]; sent: number; error: unknown }[];
      for (const fault of ["reset", "refused"] as const) {
        const clock = virtualClock();
        const wire = outage(clock, mode, fault, 60_000);
        const log = newLog();
        const { error } = await call(shipped(chat(wire.fetch), clock, log, () => sample), mode);
        runs.push({ delays: log.delays(), classes: log.classes(), sent: wire.sent(), error });
      }
      const [reset, refused] = runs as [(typeof runs)[number], (typeof runs)[number]];
      expect(isModelTransportFinal(reset.error)).toBe(true);
      expect(reset.sent).toBe(4);
      expect(reset.sent).toBe(refused.sent);
      expect(reset.classes).toEqual(["reset", "reset", "reset"]);
      expect(reset.delays[0]).toBe(Math.max(1, Math.ceil(sample * 50)));
      expect(reset.delays[0]).toBeLessThanOrEqual(50);
      expect(reset.delays.slice(1)).toEqual([Math.ceil(2_000 + sample * 1_000), Math.ceil(4_000 + sample * 2_000)]);
      expect(reset.delays.slice(1)).toEqual(refused.delays.slice(1));
    });
  }

  it("floorMs: 0 keeps the first re-send at once, and a lower maxDelayMs caps its jitter", async () => {
    const floorless = newLog();
    const clock = virtualClock();
    await call(shipped(chat(outage(clock, mode, "reset", 60_000).fetch), clock, floorless, () => 0.999, { connectionBackoff: { floorMs: 0 } }), mode);
    expect(floorless.delays()).toEqual([1, 1, 1]);
    const capped = newLog();
    const cappedClock = virtualClock();
    await call(shipped(chat(outage(cappedClock, mode, "reset", 60_000).fetch), cappedClock, capped, () => 0.999, { maxDelayMs: 10 }), mode);
    expect(capped.delays()).toEqual([10, 10, 10]);
  });
});
