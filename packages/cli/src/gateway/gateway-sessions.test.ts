import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFsGatewayDedupeStore, createGatewayRunner } from "@omega/gateway";
import type { MessageSource } from "@omega/gateway";
import type { ChatTurnRunner } from "./chat-turn.js";

import * as sessions from "./gateway-sessions.js";
import * as policyModule from "./gateway-turn-policy.js";

// Kept async so each test reads the same way it did in the RED commit (which imported the module lazily).
async function sessionsModule() {
  return sessions;
}

const group = (userId: string, extra: Partial<MessageSource> = {}): MessageSource =>
  ({ platform: "telegram", chatId: "-1001", userId, chatType: "group", ...extra });
const dm = (id: string): MessageSource => ({ platform: "telegram", chatId: id, userId: id, chatType: "dm" });

/** A fake chat runner per session that answers with the history it has seen, like a chat session would. */
function fakeRunners() {
  const histories = new Map<string, string[]>();
  const created: string[] = [];
  let active = 0;
  let maxActive = 0;
  const createRunner = async (sessionId: string): Promise<ChatTurnRunner> => {
    created.push(sessionId);
    const history = histories.get(sessionId) ?? [];
    histories.set(sessionId, history);
    return {
      model: "fake-model",
      stop: () => undefined,
      runTurn: async ({ text }) => {
        active += 1; maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        history.push(text);
        active -= 1;
        return `${sessionId} has ${history.join(" | ")}`;
      }
    };
  };
  return { histories, created, createRunner, maxActive: () => maxActive };
}

describe("gateway per-sender session ids", { timeout: 30_000 }, () => {
  it("keeps a DM's session id the single-operator bot used", async () => {
    const { gatewaySenderSessionId } = await sessionsModule();
    expect(gatewaySenderSessionId(dm("42"))).toBe("gateway-telegram-42");
  });

  it("gives each group member, and each forum topic, its own session id", async () => {
    const { gatewaySenderSessionId } = await sessionsModule();
    const ids = [group("7"), group("8"), group("7", { threadId: "10" }), group("7", { chatId: "-1002" }), dm("7")].map(gatewaySenderSessionId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toMatch(/^gateway-telegram--1001-u-7-[0-9a-f]{12}$/u);
    expect(gatewaySenderSessionId(group("7"))).toBe(ids[0]);
  });

  it("does not merge two senders whose ids clean to the same characters", async () => {
    const { gatewaySenderSessionId } = await sessionsModule();
    expect(gatewaySenderSessionId(group("a.b"))).not.toBe(gatewaySenderSessionId(group("a/b")));
  });
});

describe("gateway per-sender session brain", { timeout: 30_000 }, () => {
  it("gives two group members separate sessions and histories", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const fake = fakeRunners();
    const { brain, sessions } = createGatewaySessionBrain({ createRunner: fake.createRunner });
    const ada = await brain.runTurn({ sessionKey: "k7", source: group("7"), text: "I am Ada" });
    const bo = await brain.runTurn({ sessionKey: "k8", source: group("8"), text: "I am Bo" });
    const adaAgain = await brain.runTurn({ sessionKey: "k7", source: group("7"), text: "who am I?" });
    expect(sessions()).toHaveLength(2);
    const [adaId, boId] = sessions();
    expect(fake.histories.get(adaId!)).toEqual(["I am Ada", "who am I?"]);
    expect(fake.histories.get(boId!)).toEqual(["I am Bo"]);
    expect(ada).toBe(`${adaId} has I am Ada`);
    expect(bo).toBe(`${boId} has I am Bo`);
    expect(adaAgain).not.toContain("Bo");
  });

  it("keeps a DM in its own session, apart from the same user's group messages", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const fake = fakeRunners();
    const { brain, sessions } = createGatewaySessionBrain({ createRunner: fake.createRunner });
    await brain.runTurn({ sessionKey: "g", source: group("42"), text: "in the group" });
    await brain.runTurn({ sessionKey: "d", source: dm("42"), text: "in private" });
    expect(sessions()).toHaveLength(2);
    expect(fake.histories.get("gateway-telegram-42")).toEqual(["in private"]);
  });

  it("maps every sender to the same session after a restart", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const fake = fakeRunners();
    const first = createGatewaySessionBrain({ createRunner: fake.createRunner });
    await first.brain.runTurn({ sessionKey: "a", source: group("7"), text: "one" });
    await first.brain.runTurn({ sessionKey: "b", source: group("8"), text: "two" });
    await first.brain.runTurn({ sessionKey: "c", source: dm("42"), text: "three" });
    const before = first.sessions();
    first.stop();
    const second = createGatewaySessionBrain({ createRunner: fake.createRunner });
    await second.brain.runTurn({ sessionKey: "c", source: dm("42"), text: "four" });
    await second.brain.runTurn({ sessionKey: "b", source: group("8"), text: "five" });
    await second.brain.runTurn({ sessionKey: "a", source: group("7"), text: "six" });
    expect([...second.sessions()].sort()).toEqual([...before].sort());
    expect(fake.histories.get(before[0]!)).toEqual(["one", "six"]);
    expect(fake.histories.get(before[1]!)).toEqual(["two", "five"]);
    expect(fake.histories.get(before[2]!)).toEqual(["three", "four"]);
  });

  it("runs one turn at a time across sessions and builds one runner per session", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const fake = fakeRunners();
    const { brain } = createGatewaySessionBrain({ createRunner: fake.createRunner });
    await Promise.all([group("7"), group("8"), group("7"), dm("42"), group("8")].map((source, i) =>
      brain.runTurn({ sessionKey: String(i), source, text: `m${i}` })));
    expect(fake.maxActive()).toBe(1);
    expect(fake.created).toHaveLength(3);
  });

  it("retries a runner that failed to build, and refuses turns after stop", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const fake = fakeRunners();
    let fail = true;
    const sessions = createGatewaySessionBrain({
      createRunner: async (id) => { if (fail) { fail = false; throw new Error("backend down"); } return fake.createRunner(id); }
    });
    await expect(sessions.brain.runTurn({ sessionKey: "a", source: dm("42"), text: "x" })).rejects.toThrow("backend down");
    await expect(sessions.brain.runTurn({ sessionKey: "a", source: dm("42"), text: "y" })).resolves.toBe("gateway-telegram-42 has y");
    sessions.stop();
    await expect(sessions.brain.runTurn({ sessionKey: "a", source: dm("42"), text: "z" })).rejects.toThrow();
  });
});

describe("gateway per-sender runner args", { timeout: 30_000 }, () => {
  it("keeps --session only for the operator's own DM and gives each user their own project and stores", async () => {
    const policy = policyModule as unknown as Record<string, unknown>;
    expect(policy.gatewaySenderArgs, "gatewaySenderArgs must be implemented").toBeTypeOf("function");
    const senderArgs = policy.gatewaySenderArgs as (args: readonly string[], o: { keepExplicitSession: boolean; user?: { projectId: string; dir: string } }) => string[];
    const projectOf = policy.gatewaySenderProjectId as (project: string, platform: string, userId: string) => string;
    const dirOf = policy.gatewaySenderDir as (root: string, platform: string, userId: string) => string;
    const base = ["--platform", "telegram", "--allow", "42", "--session", "mine", "--project", "p"];
    expect(senderArgs(base, { keepExplicitSession: true })).toEqual(base);
    expect(senderArgs(base, { keepExplicitSession: false })).toEqual(["--platform", "telegram", "--allow", "42", "--project", "p"]);
    const dir = dirOf("/w", "telegram", "7");
    expect(dir).toMatch(/\/gateway\/[0-9a-f]{8}\/telegram-user-7-[0-9a-f]{8}$/u);
    expect(dir.startsWith("/w/")).toBe(false);
    expect(dirOf("/w", "telegram", "a.b")).not.toBe(dirOf("/w", "telegram", "a/b"));
    expect(senderArgs([...base, "--memory-store", "m.json", "--solo", "--brain-dir", "b", "--session-store", "s.json"],
      { keepExplicitSession: false, user: { projectId: projectOf("p", "telegram", "7"), dir } }))
      .toEqual(["--platform", "telegram", "--allow", "42", "--project", "p-telegram-user-7",
        "--session-store", `${dir}/chat-sessions.json`, "--memory-store", `${dir}/chat-memory.json`, "--brain-dir", `${dir}/brain`]);
    expect(senderArgs(["--workspace-id", "w", "--new-session"], { keepExplicitSession: false, user: { projectId: "x", dir: "/d" } }))
      .toEqual(["--new-session", "--project", "x", "--session-store", "/d/chat-sessions.json", "--memory-store", "/d/chat-memory.json", "--brain-dir", "/d/brain"]);
  });

  it("answers a slash command with the refusal, without building a runner, when asked to", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const fake = fakeRunners();
    const { brain } = createGatewaySessionBrain({ createRunner: fake.createRunner, slashCommandReply: "no slash" });
    await expect(brain.runTurn({ sessionKey: "a", source: dm("42"), text: "  /sessions" })).resolves.toBe("no slash");
    expect(fake.created).toEqual([]);
    await expect(brain.runTurn({ sessionKey: "a", source: dm("42"), text: "what is /etc?" })).resolves.toBe("gateway-telegram-42 has what is /etc?");
  });
});

describe("gateway per-user directories are private and outside the working directory", { timeout: 30_000 }, () => {
  const policy = policyModule as unknown as Record<string, (...a: unknown[]) => string>;
  it("puts each user's directory under the Omega home, keyed by the workspace, never inside the workspace", () => {
    const dir = policy.gatewaySenderDir!("/w", "telegram", "7", { OMEGA_HOME: "/h" });
    expect(dir).toMatch(/^\/h\/gateway\/[0-9a-f]{8}\/telegram-user-7-[0-9a-f]{8}$/u);
    expect(policy.gatewaySenderDir!("/w2", "telegram", "7", { OMEGA_HOME: "/h" })).not.toBe(dir);
  });

  it.skipIf(process.platform === "win32")("creates the directories 0700 and tightens one that is looser", () => {
    const home = mkdtempSync(join(tmpdir(), "omega-gw-priv-"));
    const dir = policy.gatewaySenderDir!("/w", "telegram", "7", { OMEGA_HOME: home });
    expect(policy.ensureGatewaySenderDir, "ensureGatewaySenderDir must be implemented").toBeTypeOf("function");
    mkdirSync(join(home, "gateway"), { recursive: true, mode: 0o755 });
    chmodSync(join(home, "gateway"), 0o755);
    policy.ensureGatewaySenderDir!(dir, home);
    for (const d of [join(home, "gateway"), join(dir, ".."), dir]) expect(statSync(d).mode & 0o777).toBe(0o700);
  });
});

describe("gateway turn deadline and queue bound", { timeout: 4_000 }, () => {
  afterEach(() => { vi.useRealTimers(); });
  it("abandons a turn that never settles, answers that sender with a fixed line and serves the next sender", async () => {
    vi.useFakeTimers();
    try {
      const { createGatewaySessionBrain } = await sessionsModule();
      const stopped: string[] = [];
      const createRunner = async (id: string): Promise<ChatTurnRunner> => ({
        model: "m",
        stop: () => { stopped.push(id); },
        runTurn: ({ text }) => text === "hang" ? new Promise<string>(() => undefined) : Promise.resolve(`${id} ok`)
      });
      const { brain } = createGatewaySessionBrain({ createRunner, turnTimeoutMs: 1000, timeoutReply: "too slow" } as never);
      const hung = brain.runTurn({ sessionKey: "a", source: dm("42"), text: "hang" });
      const next = brain.runTurn({ sessionKey: "b", source: dm("43"), text: "hello" });
      await vi.advanceTimersByTimeAsync(1500);
      await expect(hung).resolves.toBe("too slow");
      await expect(next).resolves.toBe("gateway-telegram-43 ok");
      expect(stopped).toContain("gateway-telegram-42");
    } finally { vi.useRealTimers(); }
  });

  it("abandons a turn whose runner build never settles, serves the next sender, and stops that runner once it is built", async () => {
    vi.useFakeTimers();
    try {
      const { createGatewaySessionBrain } = await sessionsModule();
      const stopped: string[] = [];
      let finishBuild: () => void = () => undefined;
      const runnerFor = (id: string): ChatTurnRunner => ({ model: "m", stop: () => { stopped.push(id); }, runTurn: () => Promise.resolve(`${id} ok`) });
      const createRunner = (id: string): Promise<ChatTurnRunner> => id === "gateway-telegram-42"
        ? new Promise<ChatTurnRunner>((resolve) => { finishBuild = () => resolve(runnerFor(id)); })
        : Promise.resolve(runnerFor(id));
      const { brain, sessions: open } = createGatewaySessionBrain({ createRunner, turnTimeoutMs: 1000, timeoutReply: "too slow" } as never);
      const outcomes: Record<string, string> = {};
      void brain.runTurn({ sessionKey: "a", source: dm("42"), text: "hello" }).then((r) => { outcomes["42"] = r; });
      void brain.runTurn({ sessionKey: "b", source: dm("43"), text: "hello" }).then((r) => { outcomes["43"] = r; });
      await vi.advanceTimersByTimeAsync(1500);
      expect(outcomes).toEqual({ "42": "too slow", "43": "gateway-telegram-43 ok" });
      // The abandoned build is dropped, and its runner is stopped once the build finishes.
      expect(open()).not.toContain("gateway-telegram-42");
      finishBuild();
      await vi.advanceTimersByTimeAsync(10);
      expect(stopped).toContain("gateway-telegram-42");
    } finally { vi.useRealTimers(); }
  });

  it("refuses a sender's messages beyond the queue bound with a fixed line, without holding the queue", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    let release: (v: string) => void = () => undefined;
    const createRunner = async (): Promise<ChatTurnRunner> => ({
      model: "m", stop: () => undefined,
      runTurn: ({ text }) => text === "first" ? new Promise<string>((r) => { release = r; }) : Promise.resolve(`done ${text}`)
    });
    const { brain } = createGatewaySessionBrain({ createRunner, maxQueuedPerSender: 2, busyReply: "busy" } as never);
    const first = brain.runTurn({ sessionKey: "a", source: dm("42"), text: "first" });
    const second = brain.runTurn({ sessionKey: "a", source: dm("42"), text: "second" });
    await expect(brain.runTurn({ sessionKey: "a", source: dm("42"), text: "third" })).resolves.toBe("busy");
    const other = brain.runTurn({ sessionKey: "b", source: dm("43"), text: "other" });
    release("first done");
    await expect(other).resolves.toBe("done other");
    await expect(first).resolves.toBe("first done");
    await expect(second).resolves.toBe("done second");
  });
});

describe("gateway resident runner lifecycle", { timeout: 4_000 }, () => {
  afterEach(() => { vi.useRealTimers(); });

  it("evicts an idle runner, stops it, and rebuilds the same durable session", async () => {
    vi.useFakeTimers();
    try {
      const { createGatewaySessionBrain } = await sessionsModule();
      const created: string[] = [];
      const stopped: string[] = [];
      const histories = new Map<string, string[]>();
      const createRunner = async (id: string): Promise<ChatTurnRunner> => {
        created.push(id);
        const history = histories.get(id) ?? [];
        histories.set(id, history);
        return {
          model: "m",
          stop: () => { stopped.push(id); },
          runTurn: async ({ text }) => { history.push(text); return history.join(" | "); }
        };
      };
      const { brain, sessions: resident, stop } = createGatewaySessionBrain({
        createRunner,
        idleTimeoutMs: 100,
        maxResidentRunners: 0
      });
      const source = dm("42");
      await expect(brain.runTurn({ sessionKey: "a", source, text: "one" })).resolves.toBe("one");
      expect(resident()).toEqual(["gateway-telegram-42"]);
      await vi.advanceTimersByTimeAsync(99);
      expect(stopped).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(resident()).toEqual([]);
      expect(stopped).toEqual(["gateway-telegram-42"]);

      await expect(brain.runTurn({ sessionKey: "b", source, text: "two" })).resolves.toBe("one | two");
      expect(created).toEqual(["gateway-telegram-42", "gateway-telegram-42"]);
      stop();
    } finally { vi.useRealTimers(); }
  });

  it("keeps a new-session conversation across an idle runner rebuild", async () => {
    vi.useFakeTimers();
    try {
      const { createGatewaySessionBrain } = await sessionsModule();
      const args = ["--platform", "telegram", "--allow", "42", "--new-session"];
      const createdArgs: string[][] = [];
      const history: string[] = [];
      const createRunner = async (id: string): Promise<ChatTurnRunner> => {
        const fresh = policyModule.gatewayFreshSessionId(id, "run-1");
        createdArgs.push(policyModule.gatewayControllerArgs(args, id, fresh));
        return {
          model: "m",
          stop: () => undefined,
          runTurn: async ({ text }) => { history.push(text); return history.join(" | "); }
        };
      };
      const { brain, stop } = createGatewaySessionBrain({ createRunner, idleTimeoutMs: 100, maxResidentRunners: 0 });
      const source = dm("42");

      await expect(brain.runTurn({ sessionKey: "a", source, text: "one" })).resolves.toBe("one");
      await vi.advanceTimersByTimeAsync(100);
      await expect(brain.runTurn({ sessionKey: "b", source, text: "two" })).resolves.toBe("one | two");

      const expected = ["--platform", "telegram", "--allow", "42", "--session", "gateway-telegram-42-run-run-1"];
      expect(createdArgs).toEqual([expected, expected]);
      stop();
    } finally { vi.useRealTimers(); }
  });

  it("evicts the least recently used cold runner when the resident cap is reached", async () => {
    vi.useFakeTimers();
    try {
      const { createGatewaySessionBrain } = await sessionsModule();
      const created: string[] = [];
      const stopped: string[] = [];
      const createRunner = async (id: string): Promise<ChatTurnRunner> => {
        created.push(id);
        return { model: "m", stop: () => { stopped.push(id); }, runTurn: async ({ text }) => text };
      };
      const { brain, sessions: resident, stop } = createGatewaySessionBrain({
        createRunner,
        idleTimeoutMs: 0,
        maxResidentRunners: 2
      });
      await brain.runTurn({ sessionKey: "a", source: dm("a"), text: "a1" });
      await vi.advanceTimersByTimeAsync(1);
      await brain.runTurn({ sessionKey: "b", source: dm("b"), text: "b1" });
      await vi.advanceTimersByTimeAsync(1);
      await brain.runTurn({ sessionKey: "a2", source: dm("a"), text: "a2" });
      await brain.runTurn({ sessionKey: "c", source: dm("c"), text: "c1" });

      expect(resident()).toEqual(["gateway-telegram-a", "gateway-telegram-c"]);
      expect(created).toEqual(["gateway-telegram-a", "gateway-telegram-b", "gateway-telegram-c"]);
      expect(stopped).toEqual(["gateway-telegram-b"]);
      stop();
    } finally { vi.useRealTimers(); }
  });

  it("does not evict a runner while its turn is active", async () => {
    vi.useFakeTimers();
    try {
      const { createGatewaySessionBrain } = await sessionsModule();
      const stopped: string[] = [];
      let resolveTurn: ((reply: string) => void) | undefined;
      const createRunner = async (id: string): Promise<ChatTurnRunner> => ({
        model: "m",
        stop: () => { stopped.push(id); },
        runTurn: () => new Promise<string>((resolve) => { resolveTurn = resolve; })
      });
      const { brain, sessions: resident } = createGatewaySessionBrain({ createRunner, idleTimeoutMs: 50, maxResidentRunners: 0 });
      const turn = brain.runTurn({ sessionKey: "a", source: dm("42"), text: "hang" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(resident()).toEqual(["gateway-telegram-42"]);
      expect(stopped).toEqual([]);

      resolveTurn!("done");
      await expect(turn).resolves.toBe("done");
      await vi.advanceTimersByTimeAsync(50);
      expect(stopped).toEqual(["gateway-telegram-42"]);
    } finally { vi.useRealTimers(); }
  });

  it("protects queued turns from cap eviction and enforces the cap after they settle", async () => {
    vi.useFakeTimers();
    try {
      const { createGatewaySessionBrain } = await sessionsModule();
      const stopped: string[] = [];
      let releaseA: ((reply: string) => void) | undefined;
      const createRunner = async (id: string): Promise<ChatTurnRunner> => ({
        model: "m",
        stop: () => { stopped.push(id); },
        runTurn: ({ text }) => id.endsWith("a") && text === "hang"
          ? new Promise<string>((resolve) => { releaseA = resolve; })
          : Promise.resolve(text)
      });
      const { brain, sessions: resident, stop } = createGatewaySessionBrain({ createRunner, idleTimeoutMs: 0, maxResidentRunners: 1 });
      await brain.runTurn({ sessionKey: "warm", source: dm("b"), text: "warm" });
      const active = brain.runTurn({ sessionKey: "active", source: dm("a"), text: "hang" });
      const queued = brain.runTurn({ sessionKey: "queued", source: dm("b"), text: "after" });
      await vi.advanceTimersByTimeAsync(100);
      expect(stopped).toEqual([]);
      expect(resident()).toEqual(["gateway-telegram-b", "gateway-telegram-a"]);

      releaseA!("done");
      await expect(active).resolves.toBe("done");
      await expect(queued).resolves.toBe("after");
      expect(resident()).toEqual(["gateway-telegram-b"]);
      expect(stopped).toEqual(["gateway-telegram-a"]);
      stop();
    } finally { vi.useRealTimers(); }
  });
});

describe("gateway sessions: topics, strangers, sender-less posts and slash gate", { timeout: 30_000 }, () => {
  it("after a stop, runs the messages still waiting in the queue but not the one whose turn had started", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const home = mkdtempSync(join(tmpdir(), "omega-gateway-queue-"));
    const ran: string[] = [];
    const bot = (settle: boolean) => {
      const { brain } = createGatewaySessionBrain({
        createRunner: async () => ({
          model: "fake-model", stop: () => undefined,
          runTurn: ({ text }) => { ran.push(text); return settle ? Promise.resolve(`re: ${text}`) : new Promise(() => undefined); }
        })
      });
      let received = 0;
      const runner = createGatewayRunner({ brain, authorize: () => true, sessionKey: () => String(received += 1),
        dedupeStore: createFsGatewayDedupeStore({ OMEGA_HOME: home }) });
      return (messageId: string) => runner.handle({ source: dm("42"), text: messageId, messageId });
    };
    const stopped = bot(false);
    void stopped("running");
    void stopped("waiting");
    await vi.waitFor(() => expect(ran).toEqual(["running"]));

    const restarted = bot(true);
    const results = await Promise.all([restarted("running"), restarted("waiting")]);
    expect(results.map((r) => [r.status, r.reply])).toEqual([["duplicate", undefined], ["ok", "re: waiting"]]);
    expect(ran).toEqual(["running", "waiting"]);
  });

  it("gives two topics of one group by one user two sessions, and a topic and no topic two sessions", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const fake = fakeRunners();
    const { brain } = createGatewaySessionBrain({ createRunner: fake.createRunner });
    for (const threadId of ["10", "11", undefined]) {
      await brain.runTurn({ sessionKey: "k", source: group("7", threadId === undefined ? {} : { threadId }), text: "hi" });
    }
    expect(new Set(fake.created).size).toBe(3);
    expect(fake.created.filter((id) => id.includes("-t-"))).toHaveLength(2);
  });

  it("does nothing for a group message from a user who is not allowed: no reply, no runner, no model call", async () => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const { gatewayIsAllowed, parseGatewayConfig } = await import("./gateway-config.js");
    const fake = fakeRunners();
    const { brain } = createGatewaySessionBrain({ createRunner: fake.createRunner });
    const runner = createGatewayRunner({ brain, authorize: gatewayIsAllowed(parseGatewayConfig(["--allow", "42,43"], { TELEGRAM_BOT_TOKEN: "t" })) });
    const result = await runner.handle({ source: group("99"), text: "hello", messageId: "1" } as never);
    expect(result.status).toBe("denied");
    expect(fake.created).toEqual([]);
    const allowedResult = await runner.handle({ source: group("42"), text: "hello", messageId: "2" } as never);
    expect(allowedResult.status).toBe("ok");
    expect(fake.created).toHaveLength(1);
  });

  it("never admits a sender-less post: it carries the chat id as its user id, which no allowed user id equals", async () => {
    const { gatewayIsAllowed, parseGatewayConfig } = await import("./gateway-config.js");
    const allow = gatewayIsAllowed(parseGatewayConfig(["--allow", "42"], { TELEGRAM_BOT_TOKEN: "t" }));
    expect(allow({ platform: "telegram", chatId: "-1001234", userId: "-1001234", chatType: "channel" } as never)).toBe(false);
  });

  it.each(["/start", " /x", "\n/x", "\t/x", "/x@bot", "/sessions extra words"])("refuses %j as a slash command without a model call", async (text) => {
    const { createGatewaySessionBrain } = await sessionsModule();
    const fake = fakeRunners();
    const { brain } = createGatewaySessionBrain({ createRunner: fake.createRunner, slashCommandReply: policyModule.GATEWAY_SLASH_REFUSAL });
    await expect(brain.runTurn({ sessionKey: "a", source: group("7"), text })).resolves.toBe(policyModule.GATEWAY_SLASH_REFUSAL);
    expect(fake.created).toEqual([]);
  });
});
