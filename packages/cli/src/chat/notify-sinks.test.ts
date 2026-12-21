import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyNotifySettingsUpdate,
  buildNotifyEventPayload,
  createNotifyRouter,
  fileNotifySettingsStore,
  formatNotifyDeliveryFailure,
  memoryNotifySettingsStore,
  NOTIFY_EVENT_PAYLOAD_PROTOCOL,
  NOTIFY_SETTINGS_PROTOCOL,
  notifySettingsFilePath,
  sanitizeNotifySettings,
  type NotifyEventPayload
} from "./notify-sinks.js";
import type { TuiNotifyDecision, TuiNotifyEvent } from "./tui/notify-policy.js";

function tempStorePath(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "omega-notify-sinks-")), "notify-settings.json");
}

describe("sanitizeNotifySettings", () => {
  it("returns defaults for garbage", () => {
    expect(sanitizeNotifySettings(undefined)).toEqual({ events: {} });
    expect(sanitizeNotifySettings("nope")).toEqual({ events: {} });
    expect(sanitizeNotifySettings([1, 2])).toEqual({ events: {} });
  });

  it("keeps only known event kinds with boolean values", () => {
    const out = sanitizeNotifySettings({
      events: { "lane-settled": false, "made-up-kind": false, approval: "no", "turn-failed": true }
    });
    expect(out.events).toEqual({ "lane-settled": false, "turn-failed": true });
  });

  it("drops an empty/invalid notifyCommand and a whitespace chat id", () => {
    expect(sanitizeNotifySettings({ notifyCommand: [] }).notifyCommand).toBeUndefined();
    expect(sanitizeNotifySettings({ notifyCommand: ["ok", "  "] }).notifyCommand).toBeUndefined();
    expect(sanitizeNotifySettings({ notifyCommand: "notify-send" }).notifyCommand).toBeUndefined();
    expect(sanitizeNotifySettings({ telegramChatId: "has space" }).telegramChatId).toBeUndefined();
    expect(sanitizeNotifySettings({ telegramChatId: "  " }).telegramChatId).toBeUndefined();
  });

  it("keeps a valid argv hook and chat id (trimmed)", () => {
    const out = sanitizeNotifySettings({ notifyCommand: ["notify-send", "--app=omega"], telegramChatId: " 12345 " });
    expect(out.notifyCommand).toEqual(["notify-send", "--app=omega"]);
    expect(out.telegramChatId).toBe("12345");
  });
});

describe("applyNotifySettingsUpdate", () => {
  it("merges event toggles per kind and preserves unknown keys a newer binary wrote", () => {
    const raw = { events: { "lane-settled": false, "future-kind": true }, futureTopLevel: 1 };
    const next = applyNotifySettingsUpdate(raw, { events: { approval: false } });
    expect(next.events).toEqual({ "lane-settled": false, "future-kind": true, approval: false });
    expect(next.futureTopLevel).toBe(1);
    expect(next.protocol).toBe(NOTIFY_SETTINGS_PROTOCOL);
  });

  it("null clears a sink key; undefined leaves it untouched", () => {
    const raw = { notifyCommand: ["hook"], telegramChatId: "9" };
    expect(applyNotifySettingsUpdate(raw, { notifyCommand: null }).notifyCommand).toBeUndefined();
    expect(applyNotifySettingsUpdate(raw, { telegramChatId: null }).telegramChatId).toBeUndefined();
    const untouched = applyNotifySettingsUpdate(raw, { events: {} });
    expect(untouched.notifyCommand).toEqual(["hook"]);
    expect(untouched.telegramChatId).toBe("9");
  });
});

describe("fileNotifySettingsStore (durable-store invariants)", () => {
  it("round-trips a save, writes 0600, and leaves no tmp file behind (atomic rename)", () => {
    const filePath = tempStorePath();
    const store = fileNotifySettingsStore(filePath);
    expect(store.persistent).toBe(true);
    expect(store.save({ events: { "schedule-fired": false }, telegramChatId: "42" })).toBe(true);
    expect(store.load()).toEqual({ events: { "schedule-fired": false }, telegramChatId: "42" });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.dirname(filePath)).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  it("quarantines a corrupt file to *.corrupt-<ts> and loads defaults instead of throwing", () => {
    const filePath = tempStorePath();
    writeFileSync(filePath, "{not json", "utf8");
    const store = fileNotifySettingsStore(filePath);
    expect(store.load()).toEqual({ events: {} });
    const entries = readdirSync(path.dirname(filePath));
    expect(entries.some((name) => /notify-settings\.json\.corrupt-\d+$/.test(name))).toBe(true);
    expect(entries.includes("notify-settings.json")).toBe(false);
    // The store is usable again right after quarantine.
    expect(store.save({ events: { approval: false } })).toBe(true);
    expect(store.load().events).toEqual({ approval: false });
  });

  it("returns false when the write cannot land (parent path is a file), never throwing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-notify-sinks-"));
    const blocker = path.join(dir, "blocker");
    writeFileSync(blocker, "i am a file", "utf8");
    const store = fileNotifySettingsStore(path.join(blocker, "notify-settings.json"));
    expect(store.save({ events: { approval: false } })).toBe(false);
    expect(store.load()).toEqual({ events: {} });
  });

  it("resolves the default path under OMEGA_HOME", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-notify-home-"));
    mkdirSync(home, { recursive: true });
    expect(notifySettingsFilePath({ OMEGA_HOME: home })).toBe(path.join(home, "notify-settings.json"));
  });
});

describe("buildNotifyEventPayload", () => {
  it("carries protocol, kind, the exact sanitized message, timestamp, and the raw event", () => {
    const event: TuiNotifyEvent = { kind: "merge-pending", taskId: "bg-7" };
    const decision: TuiNotifyDecision = { message: "Omega — merge pending: bg-7", bell: false };
    const payload = buildNotifyEventPayload(event, decision, new Date("2026-07-05T10:00:00.000Z"));
    expect(payload).toEqual({
      protocol: NOTIFY_EVENT_PAYLOAD_PROTOCOL,
      kind: "merge-pending",
      message: "Omega — merge pending: bg-7",
      bell: false,
      at: "2026-07-05T10:00:00.000Z",
      event
    });
    expect("title" in payload).toBe(false);
  });
});

interface RouterHarness {
  readonly terminal: TuiNotifyDecision[];
  readonly hooks: { argv: readonly string[]; payload: NotifyEventPayload }[];
  readonly fetches: { url: string; body: Record<string, unknown> }[];
  readonly failures: { sink: "telegram"; kind: TuiNotifyEvent["kind"]; reason: string }[];
  readonly route: (event: TuiNotifyEvent) => TuiNotifyDecision | undefined;
}

function harness(options: {
  readonly settings?: Parameters<typeof memoryNotifySettingsStore>[0];
  readonly env?: NodeJS.ProcessEnv;
} = {}): RouterHarness {
  const store = memoryNotifySettingsStore(options.settings ?? { events: {} });
  const terminal: TuiNotifyDecision[] = [];
  const hooks: { argv: readonly string[]; payload: NotifyEventPayload }[] = [];
  const fetches: { url: string; body: Record<string, unknown> }[] = [];
  const failures: { sink: "telegram"; kind: TuiNotifyEvent["kind"]; reason: string }[] = [];
  const fakeFetch = (async (url: URL | RequestInfo, init?: RequestInit) => {
    fetches.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return { json: async () => ({ ok: true }) } as Response;
  }) as typeof fetch;
  const route = createNotifyRouter({
    loadSettings: () => store.load(),
    writeTerminal: (decision) => { terminal.push(decision); },
    runHook: (argv, payloadJson) => { hooks.push({ argv, payload: JSON.parse(payloadJson) as NotifyEventPayload }); },
    fetchImpl: fakeFetch,
    env: options.env ?? {},
    onDeliveryFailure: (failure) => { failures.push(failure); },
    now: () => new Date("2026-07-05T10:00:00.000Z")
  });
  return { terminal, hooks, fetches, failures, route };
}

describe("createNotifyRouter", () => {
  const laneEvent: TuiNotifyEvent = { kind: "lane-settled", laneId: "bg-1", status: "done", task: "scan repo" };

  it("delivers to the terminal and returns the decision", () => {
    const h = harness();
    const decision = h.route(laneEvent);
    expect(decision?.message).toBe("Omega — background bg-1 done: scan repo");
    expect(h.terminal).toEqual([decision]);
    expect(h.hooks).toEqual([]);
    expect(h.fetches).toEqual([]);
  });

  it("suppresses everything when the event's toggle is off", () => {
    const h = harness({ settings: { events: { "lane-settled": false }, notifyCommand: ["hook"] } });
    expect(h.route(laneEvent)).toBeUndefined();
    expect(h.terminal).toEqual([]);
    expect(h.hooks).toEqual([]);
  });

  it("runs the argv hook with the JSON payload appended semantics (payload parses, kind matches)", () => {
    const h = harness({ settings: { events: {}, notifyCommand: ["notify-send", "--app=omega"] } });
    h.route(laneEvent);
    expect(h.hooks).toHaveLength(1);
    expect(h.hooks[0]?.argv).toEqual(["notify-send", "--app=omega"]);
    expect(h.hooks[0]?.payload.protocol).toBe(NOTIFY_EVENT_PAYLOAD_PROTOCOL);
    expect(h.hooks[0]?.payload.kind).toBe("lane-settled");
    expect(h.hooks[0]?.payload.message).toBe("Omega — background bg-1 done: scan repo");
    expect(h.hooks[0]?.payload.event).toEqual(laneEvent);
  });

  it("sends to Telegram through the gateway request builder only when chat id AND token exist", () => {
    const withToken = harness({
      settings: { events: {}, telegramChatId: "12345" },
      env: { TELEGRAM_BOT_TOKEN: "tok-abc" }
    });
    withToken.route(laneEvent);
    expect(withToken.fetches).toHaveLength(1);
    expect(withToken.fetches[0]?.url).toBe("https://api.telegram.org/bottok-abc/sendMessage");
    expect(withToken.fetches[0]?.body).toEqual({ chat_id: "12345", text: "Omega — background bg-1 done: scan repo" });

    const noToken = harness({ settings: { events: {}, telegramChatId: "12345" }, env: {} });
    noToken.route(laneEvent);
    expect(noToken.fetches).toEqual([]);
    expect(noToken.terminal).toHaveLength(1); // terminal delivery is independent of the Telegram sink
  });

  it("reports a missing Telegram token once without muting the terminal notification", () => {
    const h = harness({ settings: { events: {}, telegramChatId: "12345" }, env: {} });
    h.route(laneEvent);
    expect(h.terminal).toHaveLength(1);
    expect(h.failures).toEqual([{
      sink: "telegram",
      kind: "lane-settled",
      reason: "TELEGRAM_BOT_TOKEN is not set"
    }]);
    expect(formatNotifyDeliveryFailure(h.failures[0]!)).toBe(
      "Telegram notification failed for lane-settled: TELEGRAM_BOT_TOKEN is not set"
    );
  });

  it("reports the Telegram API reason after an asynchronous send failure", async () => {
    const failures: { sink: "telegram"; kind: TuiNotifyEvent["kind"]; reason: string }[] = [];
    const store = memoryNotifySettingsStore({ events: {}, telegramChatId: "12345" });
    const route = createNotifyRouter({
      loadSettings: () => store.load(),
      env: { TELEGRAM_BOT_TOKEN: "tok-abc" },
      fetchImpl: (async () => ({
        ok: false,
        status: 400,
        json: async () => ({ ok: false, description: "Bad Request: chat not found" })
      }) as Response) as typeof fetch,
      onDeliveryFailure: (failure) => { failures.push(failure); },
      writeTerminal: () => undefined,
      now: () => new Date("2026-07-05T10:00:00.000Z")
    });
    route({ kind: "lane-settled", laneId: "bg-1", status: "done", task: "scan repo" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(failures).toEqual([{
      sink: "telegram",
      kind: "lane-settled",
      reason: "Bad Request: chat not found"
    }]);
  });

  it("never puts the bot token from a transport error into the reported reason", async () => {
    const failures: { sink: "telegram"; kind: TuiNotifyEvent["kind"]; reason: string }[] = [];
    const route = createNotifyRouter({
      loadSettings: () => ({ events: {}, telegramChatId: "12345" }),
      env: { TELEGRAM_BOT_TOKEN: "tok-abc" },
      fetchImpl: (async (url: URL | RequestInfo) => {
        throw new Error(`request to ${String(url)} failed`);
      }) as typeof fetch,
      onDeliveryFailure: (failure) => { failures.push(failure); },
      writeTerminal: () => undefined,
      now: () => new Date("2026-07-05T10:00:00.000Z")
    });
    route({ kind: "lane-settled", laneId: "bg-1", status: "done", task: "scan repo" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(failures).toEqual([{
      sink: "telegram",
      kind: "lane-settled",
      reason: "request to https://api.telegram.org/bot<token>/sendMessage failed"
    }]);
  });

  it("a throwing hook or settings loader never breaks the route", () => {
    const terminal: TuiNotifyDecision[] = [];
    const route = createNotifyRouter({
      loadSettings: () => { throw new Error("disk on fire"); },
      writeTerminal: (decision) => { terminal.push(decision); },
      runHook: () => { throw new Error("bad hook"); },
      env: {},
      now: () => new Date(0)
    });
    // Loader threw → defaults (all on, no sinks); the event still reaches the terminal.
    expect(route(laneEvent)?.message).toContain("bg-1");
    expect(terminal).toHaveLength(1);

    const hookStore = memoryNotifySettingsStore({ events: {}, notifyCommand: ["boom"] });
    const route2 = createNotifyRouter({
      loadSettings: () => hookStore.load(),
      writeTerminal: () => undefined,
      runHook: () => { throw new Error("bad hook"); },
      env: {},
      now: () => new Date(0)
    });
    expect(() => route2(laneEvent)).not.toThrow();
  });

  it("stays fully silent for events the policy already declines (quick tool-less turn)", () => {
    const h = harness({ settings: { events: {}, notifyCommand: ["hook"] } });
    expect(h.route({ kind: "turn-complete", elapsedMs: 1_000, toolCalls: 0, replyPreview: "hi" })).toBeUndefined();
    expect(h.terminal).toEqual([]);
    expect(h.hooks).toEqual([]);
  });
});
