import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFsGatewayDedupeStore } from "./fs-stores.js";
import { createGatewayRunner } from "./runner.js";
import type { GatewayBrain, GatewayLogEvent, MessageEvent } from "./types.js";

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-gateway-dedupe-"));
  env = { OMEGA_HOME: home };
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function message(messageId: string): MessageEvent {
  return {
    source: {
      platform: "telegram",
      chatId: "chat-1",
      userId: "user-1",
      chatType: "dm",
      threadId: "thread-1",
    },
    text: "hello",
    messageId,
  };
}

function runner(brain: GatewayBrain) {
  return createGatewayRunner({
    brain,
    authorize: () => true,
    dedupeStore: createFsGatewayDedupeStore(env),
  });
}

describe("durable local gateway dedupe", () => {
  it("returns duplicate after a fresh runner is created without invoking the brain again", async () => {
    let calls = 0;
    const brain: GatewayBrain = {
      async runTurn() {
        calls += 1;
        return "ok";
      },
    };

    expect((await runner(brain).handle(message("m1"))).status).toBe("ok");
    expect((await runner(brain).handle(message("m1"))).status).toBe("duplicate");
    expect(calls).toBe(1);
  });

  it("atomically admits one of two concurrent runners", async () => {
    let calls = 0;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const brainStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const brain: GatewayBrain = {
      async runTurn() {
        calls += 1;
        started();
        await gate;
        return "ok";
      },
    };

    const first = runner(brain).handle(message("m1"));
    await brainStarted;
    const second = runner(brain).handle(message("m1"));
    expect((await second).status).toBe("duplicate");
    release();
    expect((await first).status).toBe("ok");
    expect(calls).toBe(1);
  });

  it("retains only the newest bounded claims and recovers a malformed file", () => {
    const file = path.join(home, "gateway-dedupe.json");
    writeFileSync(file, "{not json");
    const store = createFsGatewayDedupeStore(env, { cap: 2, now: () => 100 });

    expect(store.claim("first")).toBe(true);
    expect(store.claim("second")).toBe(true);
    expect(store.claim("first")).toBe(false);
    expect(store.claim("third")).toBe(true);
    expect(store.claim("first")).toBe(true);

    const saved = JSON.parse(readFileSync(file, "utf8")) as { rows: Array<{ key: string }> };
    expect(saved.rows).toHaveLength(2);
    expect(saved.rows.map((row) => row.key)).toEqual(["third", "first"]);
    expect(store.claim("second")).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("keeps each bot's claims apart in one home", () => {
    const a = createFsGatewayDedupeStore(env, { scope: "telegram:111" });
    const b = createFsGatewayDedupeStore(env, { scope: "telegram:222" });

    expect(a.claim("telegram:42:10")).toBe(true);
    expect(b.claim("telegram:42:10")).toBe(true);
    expect(createFsGatewayDedupeStore(env, { scope: "telegram:111" }).claim("telegram:42:10")).toBe(
      false,
    );
  });

  it("does not run again a message whose turn a crash cut off", async () => {
    let calls = 0;
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stuck: GatewayBrain = {
      runTurn: () => {
        calls += 1;
        started();
        return new Promise<string>(() => undefined);
      },
    };
    void runner(stuck).handle(message("m1"));
    await running;

    expect((await runner(stuck).handle(message("m1"))).status).toBe("duplicate");
    expect(calls).toBe(1);
  });

  it("releases only a claim this runner made", async () => {
    const answers: GatewayBrain = { runTurn: async () => "ok" };
    const first = runner(answers);
    const own = message("m1");
    expect((await first.handle(own)).status).toBe("ok");
    const second = runner(answers);
    const copy = message("m1");
    expect((await second.handle(copy)).status).toBe("duplicate");

    second.release?.(copy); // the first runner's claim
    second.release?.(message("m1")); // never handled here
    expect((await runner(answers).handle(message("m1"))).status).toBe("duplicate");

    first.release?.(own);
    expect((await runner(answers).handle(message("m1"))).status).toBe("ok");
    first.release?.(own); // released already: the newer claim stays
    expect((await runner(answers).handle(message("m1"))).status).toBe("duplicate");
  });

  it("falls back to the in-memory ring, and still answers, when the store cannot take its lock", async () => {
    const lock = path.join(home, "gateway-dedupe.json.lock");
    writeFileSync(lock, "abandoned", { mode: 0o600 });
    // Skip the five-second wait for the abandoned lock.
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(5001);
    const events: GatewayLogEvent[] = [];
    let calls = 0;
    const gateway = createGatewayRunner({
      brain: {
        async runTurn() {
          calls += 1;
          return "ok";
        },
      },
      authorize: () => true,
      dedupeStore: createFsGatewayDedupeStore(env),
      onEvent: (event) => events.push(event),
    });

    expect((await gateway.handle(message("m1"))).status).toBe("ok");
    expect(calls).toBe(1);
    expect(
      events.some((event) => event.kind === "error" && /dedupe store: Timed out/.test(event.error)),
    ).toBe(true);
    expect((await gateway.handle(message("m1"))).status).toBe("duplicate");
    expect(calls).toBe(1);
    expect(readFileSync(lock, "utf8")).toBe("abandoned");
  });

  it("records a message only when its turn starts, so one still waiting at a stop runs after the restart", async () => {
    const started: string[] = [];
    const stuck: GatewayBrain = {
      runTurn: ({ dedupeKey }) => {
        started.push(dedupeKey!);
        return new Promise<string>(() => undefined);
      },
    };
    const stopped = runner(stuck);
    void stopped.handle(message("running"));
    void stopped.handle(message("waiting"));
    await vi.waitFor(() => expect(started).toEqual(["running"]));

    const restarted = runner({ runTurn: async () => "ok" });
    expect((await restarted.handle(message("running"))).status).toBe("duplicate");
    expect((await restarted.handle(message("waiting"))).status).toBe("ok");
  });

  it("never records a message the bot did not admit", async () => {
    const denying = createGatewayRunner({
      brain: { runTurn: async () => "ok" },
      dedupeStore: createFsGatewayDedupeStore(env),
    });
    expect((await denying.handle(message("m1"))).status).toBe("denied");
    expect(existsSync(path.join(home, "gateway-dedupe.json"))).toBe(false);
  });

  it("admits a retry of a message whose authorization threw", async () => {
    const first = createGatewayRunner({
      brain: {
        async runTurn() {
          return "ok";
        },
      },
      authorize: () => {
        throw new Error("temporarily unavailable");
      },
      dedupeStore: createFsGatewayDedupeStore(env),
    });
    await expect(first.handle(message("m1"))).rejects.toThrow("temporarily unavailable");

    let calls = 0;
    const second = createGatewayRunner({
      brain: {
        async runTurn() {
          calls += 1;
          return "ok";
        },
      },
      authorize: () => true,
      dedupeStore: createFsGatewayDedupeStore(env),
    });
    expect((await second.handle(message("m1"))).status).toBe("ok");
    expect(calls).toBe(1);
  });
});
