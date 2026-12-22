import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { parseGatewayConfig, gatewayIsAllowed } from "./gateway-config.js";
import { runGatewayCommand } from "./gateway-command.js";
import { GATEWAY_BUSY_REPLY, GATEWAY_TIMEOUT_REPLY } from "./gateway-sessions.js";
import { createChatTurnRunner } from "./chat-turn.js";
import type { ChatCommandIo } from "../chat/types.js";
import type { MessageSource } from "@omega/gateway";

// The spy that proves a refused start never builds the chat runtime (and keeps the real TUI controller out).
vi.mock("./chat-turn.js", () => ({
  createChatTurnRunner: vi.fn(async () => ({ runTurn: async () => "", model: "mock-model", stop: () => {} }))
}));

const env = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...over });
const src = (userId: string): MessageSource => ({ platform: "telegram", chatId: "c", userId, chatType: "dm" });

describe("parseGatewayConfig", () => {
  it("defaults to telegram and reports missing token + missing allowlist", () => {
    const cfg = parseGatewayConfig([], env());
    expect(cfg.platform).toBe("telegram");
    expect(cfg.token).toBeUndefined();
    expect(cfg.errors.join(" ")).toMatch(/TELEGRAM_BOT_TOKEN/);
    expect(cfg.errors.join(" ")).toMatch(/--allow/);
  });

  it("is clean with a token + an allowlist", () => {
    const cfg = parseGatewayConfig(["--allow", "111,222"], env({ TELEGRAM_BOT_TOKEN: "tok" }));
    expect(cfg.errors).toEqual([]);
    expect(cfg.token).toBe("tok");
    expect([...cfg.allowed]).toEqual(["111", "222"]);
  });

  it("merges --allow with TELEGRAM_ALLOWED_USERS", () => {
    const cfg = parseGatewayConfig(["--allow", "111"], env({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_ALLOWED_USERS: "222, 333" }));
    expect([...cfg.allowed].sort()).toEqual(["111", "222", "333"]);
  });

  it("--allow-all satisfies the parse-level access requirement (runGatewayCommand then refuses it)", () => {
    const cfg = parseGatewayConfig(["--allow-all"], env({ TELEGRAM_BOT_TOKEN: "t" }));
    expect(cfg.errors).toEqual([]);
    expect(cfg.allowAll).toBe(true);
  });

  it("collects EVERY --allow occurrence, not just the first", () => {
    const cfg = parseGatewayConfig(["--allow", "42", "--allow", "43"], env({ TELEGRAM_BOT_TOKEN: "t" }));
    expect([...cfg.allowed]).toEqual(["42", "43"]);
  });

  it("rejects an unbuilt platform", () => {
    const cfg = parseGatewayConfig(["--platform", "whatsapp"], env({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_ALLOWED_USERS: "1" }));
    expect(cfg.errors.join(" ")).toMatch(/whatsapp.*isn't built|only "telegram"/);
  });
});

describe("gateway allowlist id hygiene", () => {
  it.each(["42/../x", "+42", "042", "-42", "4 2", "abc", "4.2", "0"])("refuses the allowlist id %j before it can name a directory", (id) => {
    const cfg = parseGatewayConfig(["--allow", id], env({ TELEGRAM_BOT_TOKEN: "t" }));
    expect(cfg.errors.join(" ")).toMatch(/plain positive integer|not a Telegram user id/);
  });
  it("refuses an empty entry in a comma list and accepts plain integers", () => {
    const bad = parseGatewayConfig(["--allow", "42,,43"], env({ TELEGRAM_BOT_TOKEN: "t" }));
    expect(bad.errors.join(" ")).toMatch(/empty|plain positive integer/);
    expect(parseGatewayConfig(["--allow", "42,43"], env({ TELEGRAM_BOT_TOKEN: "t" })).errors).toEqual([]);
  });
});

describe("gatewayIsAllowed", () => {
  it("allowlist gates by user id (default DENY)", () => {
    const allow = gatewayIsAllowed(parseGatewayConfig(["--allow", "111"], env({ TELEGRAM_BOT_TOKEN: "t" })));
    expect(allow(src("111"))).toBe(true);
    expect(allow(src("999"))).toBe(false);
  });
  it("--allow-all lets everyone through", () => {
    const allow = gatewayIsAllowed(parseGatewayConfig(["--allow-all"], env({ TELEGRAM_BOT_TOKEN: "t" })));
    expect(allow(src("anyone"))).toBe(true);
  });
});

describe("runGatewayCommand access guard (one session per sender)", () => {
  // Each run gets its own working directory, apart from the Omega home the tests pass in OMEGA_HOME.
  function harness(envOver: Record<string, string>, workspace = mkdtempSync(join(tmpdir(), "omega-gw-work-"))): { io: ChatCommandIo; text: () => string; workspace: string } {
    let buf = "";
    const io: ChatCommandIo = { env: env(envOver), workspace, stdout: { write: (s: string) => { buf += s; return true; } } };
    return { io, text: () => buf, workspace };
  }

  afterEach(() => {
    vi.mocked(createChatTurnRunner).mockClear();
    vi.unstubAllGlobals();
  });

  it("refuses --allow-all before the chat runtime is built, because every admitted turn runs tools here", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE" });
    const code = await runGatewayCommand(["--platform", "telegram", "--allow-all"], h.io);
    expect(vi.mocked(createChatTurnRunner)).not.toHaveBeenCalled();
    expect(code).toBe(1);
    expect(h.text()).toMatch(/--allow-all is refused: every admitted message runs the chat agent's tools in this working directory/);
    expect(h.text()).not.toMatch(/ONE shared chat session/);
  });

  it("refuses --session with more than one allowed user, before the chat runtime is built", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE" });
    const code = await runGatewayCommand(["--platform", "telegram", "--allow", "42,43", "--session", "mine"], h.io);
    expect(vi.mocked(createChatTurnRunner)).not.toHaveBeenCalled();
    expect(code).toBe(1);
    expect(h.text()).toMatch(/--session names one saved chat session, but 2 user ids are allowed \(42, 43\)/);
  });

  it.each([
    ["two --allow flags", ["--platform", "telegram", "--allow", "42", "--allow", "43"], {}],
    ["a comma list of two", ["--platform", "telegram", "--allow", "42,43"], {}],
    ["TELEGRAM_ALLOWED_USERS with two ids", ["--platform", "telegram"], { TELEGRAM_ALLOWED_USERS: "42,43" }]
  ] as const)("starts with %s: each sender gets their own session", async (_label, args, extraEnv) => {
    // getMe answers ok:false so the start stops right after the first session is built, instead of polling.
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    const home = mkdtempSync(join(tmpdir(), "omega-gw-home-"));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE", OMEGA_HOME: home, ...extraEnv });
    const code = await runGatewayCommand([...args], h.io);
    expect(h.text()).not.toMatch(/ONE shared chat session|single operator/);
    expect(h.text()).toMatch(/couldn't connect/);
    expect(code).toBe(1);
    expect(vi.mocked(createChatTurnRunner)).toHaveBeenCalledTimes(1);
    const first = vi.mocked(createChatTurnRunner).mock.calls[0]![0];
    expect(first.sessionId).toBe("gateway-telegram-42");
    // With two users, the first user's memory gets its own project.
    expect(first.args).toContain("--project");
    expect(first.args[first.args.indexOf("--project") + 1]).toMatch(/-telegram-user-42$/);
    expect(first.args[first.args.indexOf("--session-store") + 1]).toMatch(new RegExp(`^${home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/gateway/[0-9a-f]{8}/telegram-user-42-[0-9a-f]{8}/chat-sessions\\.json$`, "u"));
    expect(first.args[first.args.indexOf("--memory-store") + 1]).toMatch(new RegExp(`^${home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/gateway/[0-9a-f]{8}/telegram-user-42-[0-9a-f]{8}/chat-memory\\.json$`, "u"));
    expect(first.args[first.args.indexOf("--brain-dir") + 1]).toMatch(new RegExp(`^${home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/gateway/[0-9a-f]{8}/telegram-user-42-[0-9a-f]{8}/brain$`, "u"));
  });

  it.each([
    ["--solo", ["--solo"], /--solo/],
    ["--memory-store", ["--memory-store", "m.json"], /--memory-store/],
    ["--session-store", ["--session-store", "s.json"], /--session-store/],
    ["--brain-dir", ["--brain-dir", "b"], /--brain-dir/]
  ] as const)("refuses %s with more than one allowed user instead of dropping it silently", async (_flag, extra, pattern) => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE" });
    const code = await runGatewayCommand(["--platform", "telegram", "--allow", "42,43", ...extra], h.io);
    expect(vi.mocked(createChatTurnRunner)).not.toHaveBeenCalled();
    expect(code).toBe(1);
    expect(h.text()).toMatch(pattern);
    expect(h.text()).toMatch(/more than one|2 user ids/);
  });

  it("keeps the per-user stores in a 0700 directory under the Omega home, outside the working directory", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    const home = mkdtempSync(join(tmpdir(), "omega-gw-home-"));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE", OMEGA_HOME: home });
    await runGatewayCommand(["--platform", "telegram", "--allow", "42,43"], h.io);
    const first = vi.mocked(createChatTurnRunner).mock.calls[0]![0];
    const store = first.args[first.args.indexOf("--session-store") + 1]!;
    expect(store.startsWith(h.workspace + sep)).toBe(false);
    expect(store.startsWith(home + sep)).toBe(true);
    if (process.platform !== "win32") expect(statSync(join(store, "..")).mode & 0o777).toBe(0o700);
  });

  it.each([
    ["no value", ["--turn-timeout", "--new-session"], /--turn-timeout takes a whole number of seconds \(0 turns the deadline off\), and none was given/],
    ["more than 2147483 seconds", ["--turn-timeout", "2147484"], /--turn-timeout is at most 2147483 seconds/]
  ] as const)("refuses --turn-timeout with %s before the chat runtime is built", async (_label, extra, pattern) => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE" });
    const code = await runGatewayCommand(["--platform", "telegram", "--allow", "42", ...extra], h.io);
    expect(code).toBe(1);
    expect(h.text()).toMatch(pattern);
    expect(vi.mocked(createChatTurnRunner)).not.toHaveBeenCalled();
  });

  it("accepts --turn-timeout 2147483, the longest deadline a timer can hold", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE" });
    await runGatewayCommand(["--platform", "telegram", "--allow", "42", "--turn-timeout", "2147483"], h.io);
    expect(h.text()).toMatch(/couldn't connect/);
    expect(vi.mocked(createChatTurnRunner)).toHaveBeenCalledTimes(1);
  });

  it("chooses one fresh session id for the whole new-session run", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE" });
    await runGatewayCommand(["--platform", "telegram", "--allow", "42", "--new-session"], h.io);
    const first = vi.mocked(createChatTurnRunner).mock.calls[0]![0];
    expect(first.sessionId).toBe("gateway-telegram-42");
    expect(first.freshSessionId).toMatch(/^gateway-telegram-42-run-[0-9a-f-]{36}$/u);
  });

  it("refuses more than one allowed user when the per-user stores would sit inside the working directory, naming OMEGA_HOME", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: false }) })));
    // The bot runs from the directory that holds the Omega home, as `cd ~` with OMEGA_HOME unset would.
    const workspace = mkdtempSync(join(tmpdir(), "omega-gw-parent-"));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE", OMEGA_HOME: join(workspace, ".omega") }, workspace);
    const code = await runGatewayCommand(["--platform", "telegram", "--allow", "42,43"], h.io);
    expect(code).toBe(1);
    expect(h.text()).toMatch(/inside this working directory/);
    expect(h.text()).toMatch(/Set OMEGA_HOME to a directory outside the working directory/);
    expect(vi.mocked(createChatTurnRunner)).not.toHaveBeenCalled();
    // One allowed user keeps the working directory's own stores, so the same layout starts.
    const single = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE", OMEGA_HOME: join(workspace, ".omega") }, workspace);
    await runGatewayCommand(["--platform", "telegram", "--allow", "42"], single.io);
    expect(single.text()).toMatch(/couldn't connect/);
  });

  it("listens for SIGINT and SIGTERM before it prints the live line, stops on the first, and leaves no listener behind", async () => {
    // A supervisor (a test harness, systemd, a container runtime) may signal the bot the moment the live line shows.
    // With the handlers installed after that line, a signal in between killed the process instead of stopping it.
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/getMe")
      ? { json: async () => ({ ok: true }) }
      : new Promise((resolve) => setTimeout(() => resolve({ json: async () => ({ ok: true, result: [] }) }), 20))));
    const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
    const added = (signal: "SIGINT" | "SIGTERM") => process.listeners(signal).filter((listener) => !before[signal].includes(listener));
    let atLiveLine: number | undefined;
    let buf = "";
    const io: ChatCommandIo = {
      env: env({ TELEGRAM_BOT_TOKEN: "123:FAKE" }),
      workspace: mkdtempSync(join(tmpdir(), "omega-gw-work-")),
      stdout: { write: (text: string) => {
        buf += text;
        if (atLiveLine === undefined && text.includes("✓ live on")) {
          atLiveLine = added("SIGINT").length + added("SIGTERM").length;
          // Stop it the way the signal would, without signalling this test process.
          setImmediate(() => { for (const listener of added("SIGTERM")) (listener as () => void)(); });
        }
        return true;
      } }
    };
    const code = await runGatewayCommand(["--platform", "telegram", "--allow", "42"], io);
    expect(atLiveLine, "a SIGINT and a SIGTERM listener are in place when the live line is written").toBe(2);
    expect(code).toBe(0);
    expect(buf).toMatch(/omega gateway — stopped\./);
    expect([added("SIGINT").length, added("SIGTERM").length]).toEqual([0, 0]);
  });

  it("through the Telegram poller, a sender past the queue bound gets the busy line while their first turn hangs, and another sender is served", { timeout: 15_000 }, async () => {
    // A stand-in Bot API: getUpdates honours the offset like Telegram, sendMessage is recorded.
    const updates = [
      ...[1, 2, 3, 4, 5, 6].map((n) => ({ update_id: n, message: { message_id: n, from: { id: 42 }, chat: { id: 42, type: "private" }, text: `a${n}` } })),
      { update_id: 7, message: { message_id: 7, from: { id: 43 }, chat: { id: 43, type: "private" }, text: "b1" } }
    ];
    const sent: Array<[string, string]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = u.split("/").pop()!.split("?")[0]!;
      if (method === "getUpdates") {
        const offset = Number(new URL(u).searchParams.get("offset"));
        const result = updates.filter((x) => x.update_id >= offset);
        await new Promise((r) => setTimeout(r, result.length > 0 ? 2 : 20));
        return { json: async () => ({ ok: true, result }) };
      }
      if (method === "sendMessage") {
        const body = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
        sent.push([String(body.chat_id), body.text]);
      }
      return { json: async () => ({ ok: true, result: { message_id: 900 + sent.length, id: 1, is_bot: true } }) };
    }));
    vi.mocked(createChatTurnRunner).mockImplementation(async () => ({
      model: "mock-model",
      stop: () => {},
      runTurn: async ({ text }) => (text === "a1" ? new Promise<string>(() => undefined) : `re:${text}`)
    }));
    const before = new Set(process.listeners("SIGTERM"));
    const home = mkdtempSync(join(tmpdir(), "omega-gw-home-"));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE", OMEGA_HOME: home });
    const run = runGatewayCommand(["--platform", "telegram", "--allow", "42,43", "--turn-timeout", "1"], h.io);
    const until = async (done: () => boolean, ms: number) => {
      for (let waited = 0; waited < ms && !done(); waited += 10) { await new Promise((r) => setTimeout(r, 10)); }
    };
    const to = (chat: string) => sent.filter(([c]) => c === chat).map(([, t]) => t);
    try {
      await until(() => h.text().includes("live on"), 2_000);
      // The first turn hangs for up to the 1 s deadline; the busy lines come well before it.
      await until(() => to("42").filter((t) => t === GATEWAY_BUSY_REPLY).length >= 2, 600);
      expect(to("42").filter((t) => t === GATEWAY_BUSY_REPLY)).toHaveLength(2);
      await until(() => to("43").includes("re:b1"), 6_000);
      expect(to("43")).toEqual(["re:b1"]);
      expect(to("42").filter((t) => t === GATEWAY_TIMEOUT_REPLY)).toHaveLength(1);
      expect(to("42").filter((t) => t.startsWith("re:a"))).toHaveLength(3);
    } finally {
      const added = process.listeners("SIGTERM").filter((l) => !before.has(l));
      for (const onStop of added) {
        process.removeListener("SIGTERM", onStop as () => void);
        process.removeListener("SIGINT", onStop as () => void);
        (onStop as () => void)();
      }
      // Let any turn still in flight (the hung one reaches its deadline) send through the stand-in, not the network.
      await new Promise((r) => setTimeout(r, 1_500));
      vi.mocked(createChatTurnRunner).mockImplementation(async () => ({ runTurn: async () => "", model: "mock-model", stop: () => {} }));
    }
    expect(await run).toBe(0);
  });

  it("still starts with a single --allow (fake Bot API), then stops cleanly", async () => {
    const methods: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const method = String(url).split("/").pop()!.split("?")[0]!;
      methods.push(method);
      if (method === "getUpdates") { await new Promise((r) => setTimeout(r, 10)); return { json: async () => ({ ok: true, result: [] }) }; }
      return { json: async () => ({ ok: true, result: { id: 1, is_bot: true } }) };
    }));
    const before = new Set(process.listeners("SIGTERM"));
    const h = harness({ TELEGRAM_BOT_TOKEN: "123:FAKE" });
    const run = runGatewayCommand(["--platform", "telegram", "--allow", "42"], h.io);
    for (let i = 0; i < 100 && !h.text().includes("live on"); i += 1) { await new Promise((r) => setTimeout(r, 5)); }
    expect(h.text()).toMatch(/live on telegram as mock-model/);
    expect(h.text()).not.toMatch(/ONE shared chat session/);
    expect(vi.mocked(createChatTurnRunner)).toHaveBeenCalledTimes(1);
    // A single operator keeps the session id and the memory project the single-operator bot used.
    expect(vi.mocked(createChatTurnRunner).mock.calls[0]![0].sessionId).toBe("gateway-telegram-42");
    expect(vi.mocked(createChatTurnRunner).mock.calls[0]![0].args).not.toContain("--project");
    expect(methods).toContain("getMe");
    // Stop the way Ctrl-C would, by calling the handler the command registered (without signalling the worker).
    const added = process.listeners("SIGTERM").filter((l) => !before.has(l));
    expect(added).toHaveLength(1);
    const onStop = added[0] as () => void;
    process.removeListener("SIGTERM", onStop);
    process.removeListener("SIGINT", onStop);
    onStop();
    expect(await run).toBe(0);
  });
});

describe("true status: omega gateway states which platforms it serves", () => {
  // The refusal and the help say what this command does (it serves telegram only) and what
  // the library has, in neutral words: no roadmap, no "isn't built yet", and no adapter named that does not exist.
  const roadmapWords = /roadmap|isn't built|not built yet|so far|coming soon|\byet\b|discord/iu;

  function harness(): { io: ChatCommandIo; text: () => string } {
    let buf = "";
    const io: ChatCommandIo = { env: env({ TELEGRAM_BOT_TOKEN: "123:FAKE" }), workspace: "/tmp", stdout: { write: (s: string) => { buf += s; return true; } } };
    return { io, text: () => buf };
  }

  it("refuses every platform but telegram, before the chat runtime is built, with a neutral reason", async () => {
    for (const platform of ["slack", "whatsapp", "echo", "discord", "teams"]) {
      const h = harness();
      const code = await runGatewayCommand(["--platform", platform, "--allow", "42"], h.io);
      expect(code, platform).toBe(1);
      expect(vi.mocked(createChatTurnRunner)).not.toHaveBeenCalled();
      expect(h.text(), platform).toContain(`platform "${platform}" is not served by omega gateway, which serves only "telegram".`);
      expect(h.text().replaceAll(`"${platform}"`, ""), platform).not.toMatch(roadmapWords);
    }
  });

  it("names a library adapter exactly for the platforms @omega/gateway has one for", async () => {
    const gateway = await import("@omega/gateway") as Record<string, unknown>;
    const factories: Record<string, unknown> = { slack: gateway.createSlackAdapter, whatsapp: gateway.createWhatsAppAdapter, echo: gateway.decodeEchoBody, teams: gateway.createTeamsAdapter };
    expect(gateway.TEAMS_PLATFORM).toBe("teams");
    for (const platform of ["slack", "whatsapp", "echo", "teams"]) {
      expect(typeof factories[platform], platform).toBe("function");
      expect(parseGatewayConfig(["--platform", platform], env()).errors.join(" ")).toContain(`The @omega/gateway library has a "${platform}" adapter`);
    }
    for (const platform of ["discord"]) {
      expect(Object.keys(gateway).filter((name) => name.toLowerCase().includes(platform))).toEqual([]);
      expect(parseGatewayConfig(["--platform", platform], env()).errors.join(" ")).toContain(`No "${platform}" adapter ships in @omega/gateway.`);
    }
  });

  it("--help says the command serves only telegram, with no roadmap wording", async () => {
    const h = harness();
    expect(await runGatewayCommand(["--help"], h.io)).toBe(0);
    expect(h.text()).toContain("--platform <telegram>   messaging platform to serve; this command serves only telegram");
    expect(h.text()).not.toMatch(roadmapWords);
  });
});
