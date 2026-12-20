import { describe, expect, it, vi } from "vitest";
import { createTelegramPoller, pollTelegramOnce, type TelegramUpdate } from "./telegram.js";
import { createGatewayRunner } from "../runner.js";
import type { GatewayBrain } from "../types.js";

const BOT = "123:ABC";
const dm = (text: string, id: number, chatId = 555): TelegramUpdate => ({ update_id: id, message: { message_id: id * 10, from: { id: 7 }, chat: { id: chatId, type: "private" }, text } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A scripted Bot API: getUpdates answers from `batches` honouring `offset` like Telegram (drops acknowledged updates). */
function botApi(initial: TelegramUpdate[]) {
  const pending = [...initial];
  const polls: number[] = [];
  const sent: string[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
    if (u.includes("getUpdates")) {
      const offset = Number(new URL(u).searchParams.get("offset"));
      polls.push(offset);
      for (let i = pending.length - 1; i >= 0; i -= 1) { if (pending[i]!.update_id < offset) { pending.splice(i, 1); } }
      await wait(1); // real I/O yields
      return { json: async () => ({ ok: true, result: [...pending] }) };
    }
    if (u.includes("sendMessage")) { sent.push(String((JSON.parse(String(init?.body)) as { text: string }).text)); }
    return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }) as unknown as typeof fetch;
  return { fetch, polls, sent, push: (u: TelegramUpdate) => pending.push(u) };
}

describe("telegram long-poll ingress: long runs", () => {
  it("acknowledges every update once: a later poll asks past the highest id and nothing is replied twice", async () => {
    const api = botApi([dm("one", 1), dm("two", 2)]);
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1) });
    expect(await poller.start()).toBe(true);
    await wait(60);
    poller.stop();
    expect(api.sent.filter((t) => t === "re:one")).toHaveLength(1);
    expect(api.sent.filter((t) => t === "re:two")).toHaveLength(1);
    expect(Math.max(...api.polls)).toBe(3);
  });

  it("picks up updates that arrive while it is running, in order, across many cycles", async () => {
    const api = botApi([]);
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0 });
    await poller.start();
    for (let i = 1; i <= 8; i += 1) { api.push(dm(`m${i}`, i)); await wait(8); }
    await wait(30);
    poller.stop();
    expect(api.sent.filter((t) => t.startsWith("re:"))).toEqual(Array.from({ length: 8 }, (_, i) => `re:m${i + 1}`));
  });

  it("a message whose turn throws does not make the poller redeliver the messages around it", async () => {
    const api = botApi([dm("good-1", 1), dm("poison", 2), dm("good-2", 3)]);
    const brain: GatewayBrain = { async runTurn({ text }) { if (text === "poison") { throw new Error("brain exploded"); } return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1) });
    await poller.start();
    await wait(80);
    poller.stop();
    expect(api.sent.filter((t) => t === "re:good-1")).toHaveLength(1);
    expect(api.sent.filter((t) => t === "re:good-2")).toHaveLength(1);
    expect(Math.max(...api.polls)).toBe(4);
  });

  it("a dispatch failure inside pollTelegramOnce still returns the offset past every update it saw", async () => {
    const fetch = (async () => ({ json: async () => ({ ok: true, result: [dm("a", 4), dm("b", 5), dm("c", 6)] }) })) as unknown as typeof globalThis.fetch;
    const seen: string[] = [];
    const next = await pollTelegramOnce({ fetch, botToken: BOT, offset: 0, timeoutSec: 0 }, async (e) => { seen.push(e.text); if (e.text === "b") { throw new Error("boom"); } });
    expect(seen).toEqual(["a", "b", "c"]);
    expect(next).toBe(7);
  });

  it("gives each long poll a deadline and resumes after an aborted request", async () => {
    const pollController = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => ms === 5_000 ? pollController.signal : realTimeout(ms));
    let polls = 0;
    const fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
      if (u.includes("getUpdates")) {
        polls += 1;
        if (polls === 1) {
          const signal = init?.signal;
          if (signal === undefined) { throw new Error("poll request did not receive a deadline"); }
          return new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        await wait(1);
        return { json: async () => ({ ok: true, result: [] }) };
      }
      return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }) as unknown as typeof fetch;
    const poller = createTelegramPoller({
      botToken: BOT,
      runner: createGatewayRunner({ brain: { async runTurn() { return "x"; } }, authorize: () => true }),
      fetch,
      timeoutSec: 0,
      errorBackoffMs: 0,
      sleep: () => wait(1)
    });
    try {
      expect(await poller.start()).toBe(true);
      await wait(0);
      pollController.abort();
      await wait(15);
      expect(polls).toBeGreaterThanOrEqual(2);
      expect(poller.getStatus().consecutiveFailures).toBe(0);
      expect(poller.getStatus().lastSuccessfulPollAt).toEqual(expect.any(Number));
    } finally {
      poller.stop();
      timeout.mockRestore();
    }
  });

  it("start() twice runs one loop: never two getUpdates in flight at once", async () => {
    let inFlight = 0; let maxInFlight = 0; let polls = 0;
    const fetch = (async (url: string) => {
      const u = String(url);
      if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
      if (u.includes("getUpdates")) { polls += 1; inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight); await wait(5); inFlight -= 1; return { json: async () => ({ ok: true, result: [] }) }; }
      return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }) as unknown as typeof fetch;
    const brain: GatewayBrain = { async runTurn() { return "x"; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch, timeoutSec: 0 });
    await poller.start();
    await poller.start();
    await wait(60);
    poller.stop();
    await wait(15);
    expect(polls).toBeGreaterThan(3);
    expect(maxInFlight).toBe(1);
  });

  it("a message whose dispatch throws is reported through onDispatchError and the poller carries on", async () => {
    const errors: Array<{ text: string; message: string }> = [];
    const api = botApi([dm("bad", 1), dm("good", 2)]);
    const brain: GatewayBrain = { async runTurn({ text }) { if (text === "bad") { throw new Error("brain exploded"); } return `re:${text}`; } };
    const poller = createTelegramPoller({
      botToken: BOT, runner: { ...createGatewayRunner({ brain, authorize: () => true }), handle: async () => { throw new Error("dispatch down"); } } as never,
      fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1),
      onDispatchError: (event, error) => { errors.push({ text: event.text, message: error instanceof Error ? error.message : String(error) }); }
    });
    await poller.start();
    await wait(40);
    poller.stop();
    expect(errors.map((e) => e.text).sort()).toEqual(["bad", "good"]);
    expect(errors.every((e) => e.message === "dispatch down")).toBe(true);
    expect(api.polls.at(-1)).toBeGreaterThan(2);
  });

  it("logs a refused chunk and tells the user the reply is incomplete", async () => {
    const pending = [dm("long", 1)];
    const attempts: string[] = [];
    const accepted: string[] = [];
    const errors: Array<{ message: string; text: string }> = [];
    let sendCount = 0;
    const fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
      if (u.includes("getUpdates")) {
        const offset = Number(new URL(u).searchParams.get("offset"));
        if (offset > 1) { pending.length = 0; }
        await wait(1);
        return { json: async () => ({ ok: true, result: [...pending] }) };
      }
      if (u.includes("sendMessage")) {
        const text = String((JSON.parse(String(init?.body)) as { text: string }).text);
        attempts.push(text);
        sendCount += 1;
        if (sendCount === 2) {
          return { status: 400, headers: new Headers(), json: async () => ({ ok: false, error_code: 400, description: "middle chunk refused" }) };
        }
        accepted.push(text);
      }
      return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }) as unknown as typeof fetch;
    const brain: GatewayBrain = { async runTurn() { return "x".repeat(9000); } };
    const poller = createTelegramPoller({
      botToken: BOT,
      runner: createGatewayRunner({ brain, authorize: () => true }),
      fetch,
      timeoutSec: 0,
      sleep: () => wait(1),
      onDeliveryError: (error, context) => { errors.push({ message: error instanceof Error ? error.message : String(error), text: context.event.text }); }
    });
    await poller.start();
    await wait(40);
    poller.stop();
    expect(attempts[0]).toHaveLength(4096);
    expect(attempts).toHaveLength(3);
    expect(accepted).toEqual(["x".repeat(4096), "Reply incomplete: some messages could not be delivered."]);
    expect(errors).toEqual([{ message: "middle chunk refused", text: "long" }]);
  });

  it("stop() ends the loop: no further getUpdates after the in-flight cycle", async () => {
    const api = botApi([]);
    const brain: GatewayBrain = { async runTurn() { return "x"; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0 });
    await poller.start();
    await wait(20);
    poller.stop();
    await wait(10);
    const settled = api.polls.length;
    await wait(40);
    expect(api.polls.length).toBe(settled);
  });

  it("survives a fetch that rejects (network down) and recovers when it returns", async () => {
    let down = true;
    const sent: string[] = [];
    const sleeps: number[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
      if (u.includes("getUpdates")) {
        if (down) { down = false; throw new Error("ECONNRESET"); }
        await wait(1);
        return { json: async () => ({ ok: true, result: sent.length === 0 ? [dm("back", 1)] : [] }) };
      }
      if (u.includes("sendMessage")) { sent.push(String((JSON.parse(String(init?.body)) as { text: string }).text)); }
      return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }) as unknown as typeof globalThis.fetch;
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch, timeoutSec: 0, sleep: async (ms) => { sleeps.push(ms); await wait(1); } });
    await poller.start();
    await wait(40);
    poller.stop();
    expect(sleeps).toHaveLength(1);
    expect(sent).toContain("re:back");
  });

  it("start() is false (not a throw) when the network is down at startup", async () => {
    const fetch = (async () => { throw new Error("ENOTFOUND"); }) as unknown as typeof globalThis.fetch;
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain: { async runTurn() { return "x"; } }, authorize: () => true }), fetch });
    await expect(poller.start()).resolves.toBe(false);
  });
});

describe("telegram long-poll ingress: concurrent dispatch", () => {
  it("concurrentDispatch: a turn that hangs does not hold a later message, and its update stays unconfirmed until it settles", async () => {
    const api = botApi([dm("hang", 1, 555), dm("quick", 2, 556)]);
    let release: (reply: string) => void = () => undefined;
    const brain: GatewayBrain = { runTurn({ text }) { return text === "hang" ? new Promise<string>((r) => { release = r; }) : Promise.resolve(`re:${text}`); } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    expect(await poller.start()).toBe(true);
    try {
      await wait(60);
      // The later message was answered while the first turn still runs, exactly once although Telegram returned it on every poll.
      expect(api.sent.filter((t) => t === "re:quick")).toHaveLength(1);
      // No poll confirmed the update whose turn is still running.
      expect(Math.max(...api.polls)).toBe(1);
      release("re:hang");
      await wait(60);
      expect(api.sent.filter((t) => t === "re:hang")).toHaveLength(1);
      expect(api.sent.filter((t) => t === "re:quick")).toHaveLength(1);
      expect(Math.max(...api.polls)).toBe(3);
    } finally {
      poller.stop();
      release("re:hang");
    }
  });

  it("concurrentDispatch: a poller started after a crash gets the update whose turn never settled again", async () => {
    const api = botApi([dm("hang", 1, 555), dm("quick", 2, 556)]);
    const hung: GatewayBrain = { runTurn({ text }) { return text === "hang" ? new Promise<string>(() => undefined) : Promise.resolve(`re:${text}`); } };
    const first = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain: hung, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await first.start();
    await wait(40);
    first.stop();
    await wait(20);
    const seen: string[] = [];
    const brain: GatewayBrain = { async runTurn({ text }) { seen.push(text); return `again:${text}`; } };
    const second = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await second.start();
    await wait(40);
    second.stop();
    expect(seen).toContain("hang");
    expect(api.sent.filter((t) => t === "again:hang")).toHaveLength(1);
  });

  it("concurrentDispatch: a delivery that throws is reported once and its update is confirmed", async () => {
    const api = botApi([dm("bad", 1)]);
    const errors: string[] = [];
    const brain: GatewayBrain = { async runTurn() { return "x"; } };
    const poller = createTelegramPoller({
      botToken: BOT, runner: { ...createGatewayRunner({ brain, authorize: () => true }), handle: async () => { throw new Error("dispatch down"); } } as never,
      fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true,
      onDispatchError: (event) => { errors.push(event.text); }
    });
    await poller.start();
    await wait(40);
    poller.stop();
    expect(errors).toEqual(["bad"]);
    expect(Math.max(...api.polls)).toBe(2);
  });
});
