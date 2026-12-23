import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFsGatewayDedupeStore } from "@omega/gateway";
import { afterEach, describe, expect, it } from "vitest";

/** The built command, a Bot API stub and a model stub, each its own server on 127.0.0.1, with real sockets and signals. */
const cli = resolve(import.meta.dirname, "../../dist/index.js");
const SEEN_BOUND_MS = 60_000;
/** Longer than the time a running turn gets plus the time the last calls to Telegram get; far shorter than a turn's deadline. */
const EXIT_BOUND_MS = 20_000;

interface Update {
  readonly id: number;
  readonly text: string;
  readonly from: number;
}

/** An MCP server that stays up without its input, ignores SIGTERM and writes down its pid. "silent": every one after the first never answers. */
const mcpServer = `
const { appendFileSync, readFileSync } = require("node:fs");
const [, , pids, mode] = process.argv;
appendFileSync(pids, process.pid + "\\n");
process.on("SIGTERM", () => {});
setInterval(() => {}, 60_000);
const silent = mode === "silent" && readFileSync(pids, "utf8").trim().split("\\n").length > 1;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (silent || id === undefined) return;
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } }
    : { tools: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;
/** How many processes run `sleep <seconds>`. */
const sleeping = (seconds: string): number =>
  execFileSync("ps", ["-axo", "command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.trim() === `sleep ${seconds}`).length;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits for `check` after every change `changed` reports, and fails with `what` when the bound passes first. */
function createSignal() {
  const waiting = new Set<() => void>();
  return {
    changed: () => {
      for (const wake of [...waiting]) wake();
    },
    until: (what: string, check: () => boolean): Promise<void> =>
      new Promise((done, fail) => {
        const timer = setTimeout(() => {
          waiting.delete(wake);
          fail(new Error(`not seen in time: ${what}`));
        }, SEEN_BOUND_MS);
        const wake = (): void => {
          if (check()) {
            clearTimeout(timer);
            waiting.delete(wake);
            done();
          }
        };
        waiting.add(wake);
        wake();
      }),
  };
}

const read = async (req: IncomingMessage): Promise<string> => {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  return body;
};
const json = (res: ServerResponse, value: unknown): void => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Telegram's own rules: an update stays until a getUpdates asks past it, and a poll with nothing to return is held open. */
async function startWorld(mcp?: "deaf" | "silent") {
  const signal = createSignal();
  const pending: Update[] = [];
  const sent: string[] = [];
  const asked: string[] = [];
  const held: ServerResponse[] = [];
  const holdSends = { on: false, waiting: [] as Array<() => void> };
  /** A stop's last getUpdates takes 0.9 s, and the sends still held are accepted `acceptAfterMs` into it. */
  const lastConfirmation = { acceptAfterMs: undefined as number | undefined, seen: 0 };
  const model = { answers: false, command: "", padding: "", waiting: [] as Array<() => void> };
  const telegram = createServer(
    (req, res) =>
      void (async () => {
        const url = new URL(req.url ?? "/", "http://stub");
        const body = await read(req);
        if (url.pathname.endsWith("/getMe"))
          return json(res, { ok: true, result: { id: 1, is_bot: true } });
        if (url.pathname.endsWith("/getUpdates")) {
          const offset = Number(url.searchParams.get("offset"));
          for (let index = pending.length - 1; index >= 0; index -= 1)
            if (pending[index]!.id < offset) pending.splice(index, 1);
          const result = pending.map(({ id, text, from }) => ({
            update_id: id,
            message: {
              message_id: id * 10,
              from: { id: from },
              chat: { id: from, type: "private" },
              text,
            },
          }));
          signal.changed();
          if (
            lastConfirmation.acceptAfterMs !== undefined &&
            url.searchParams.get("limit") === "1"
          ) {
            lastConfirmation.seen += 1;
            setTimeout(() => {
              for (const accept of holdSends.waiting.splice(0)) accept();
            }, lastConfirmation.acceptAfterMs);
            await new Promise((done) => setTimeout(done, 900));
          }
          if (result.length > 0 || url.searchParams.get("timeout") === "0")
            return json(res, { ok: true, result });
          held.push(res);
          res.on("close", () => {
            held.splice(held.indexOf(res), 1);
            signal.changed();
          });
          signal.changed();
          return;
        }
        if (url.pathname.endsWith("/sendMessage")) {
          sent.push((JSON.parse(body) as { text: string }).text);
          signal.changed();
          const accept = (): void => json(res, { ok: true, result: { message_id: 1 } });
          if (holdSends.on) return void holdSends.waiting.push(accept); // not answered until a test accepts it
          return accept();
        }
        return json(res, { ok: true, result: true });
      })().catch(() => res.destroy()),
  );
  const endpoint = createServer(
    (req, res) =>
      void (async () => {
        const body = await read(req);
        if (req.method !== "POST") return json(res, { data: [{ id: "my-model" }] });
        const request = JSON.parse(body) as {
          stream?: boolean;
          messages: Array<{ role: string; content: unknown }>;
        };
        const last = request.messages.filter((message) => message.role === "user").at(-1);
        const text =
          typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
        const answer = (): void => {
          const content = `re:${/one|two|six/u.exec(text)?.[0]}${model.padding}`; // the user's words come first; recalled context may follow
          if (request.stream !== true)
            return json(res, {
              id: "r",
              object: "chat.completion",
              model: "my-model",
              choices: [
                { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            });
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const choice of [
            { index: 0, delta: { role: "assistant", content }, finish_reason: null },
            { index: 0, delta: {}, finish_reason: "stop" },
          ]) {
            res.write(
              `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", model: "my-model", choices: [choice] })}\n\n`,
            );
          }
          res.end("data: [DONE]\n\n");
        };
        asked.push(text);
        if (model.command !== "" && request.messages.at(-1)?.role !== "tool") {
          const call = {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "shell", arguments: JSON.stringify({ command: model.command }) },
          };
          const delta = { role: "assistant", content: null, tool_calls: [call] };
          const choice = { index: 0, finish_reason: "tool_calls" };
          if (request.stream !== true)
            return json(res, { choices: [{ ...choice, message: delta }] });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({ choices: [{ ...choice, delta }] })}\n\ndata: [DONE]\n\n`,
          );
          return;
        }
        if (model.answers) answer();
        else model.waiting.push(answer);
        signal.changed();
      })().catch(() => res.destroy()),
  );
  const [telegramUrl, modelUrl, root] = [
    await listen(telegram),
    await listen(endpoint),
    await mkdtemp(join(tmpdir(), "omega-gateway-stop-")),
  ];
  await Promise.all([mkdir(join(root, "bot")), mkdir(join(root, "home"))]);
  // Sends the Bot API's fixed origin to the stub; everything else in the process is the real thing.
  const preload = `data:text/javascript,${encodeURIComponent(`const real = globalThis.fetch;
    globalThis.fetch = (input, init) => real(String(input?.url ?? input).replace("https://api.telegram.org", ${JSON.stringify(telegramUrl)}), init);`)}`;
  const env = {
    PATH: process.env.PATH,
    HOME: join(root, "home"),
    OMEGA_HOME: join(root, "home", ".omega"),
    TMPDIR: root,
    OMEGA_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    TELEGRAM_BOT_TOKEN: "1:stub",
    OMEGA_MODEL_BASE_URL: `${modelUrl}/v1`,
    OMEGA_MODEL: "my-model",
    OMEGA_MODEL_API_KEY: "stub",
  };
  const bots: ChildProcess[] = [];
  const pidFile = join(root, "mcp.pids");
  const mcpPids = async (): Promise<number[]> =>
    (await readFile(pidFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  if (mcp !== undefined) {
    const script = join(root, "mcp-server.cjs");
    await writeFile(script, mcpServer);
    await mkdir(join(root, "home", ".omega"));
    await writeFile(
      join(root, "home", ".omega", "config.json"),
      JSON.stringify({
        mcpServers: [{ name: "stub", command: process.execPath, args: [script, pidFile, mcp] }],
      }),
    );
  }

  return {
    mcpPids,
    pending,
    sent,
    asked,
    held,
    holdSends,
    lastConfirmation,
    model,
    until: signal.until,
    recordLock: join(root, "home", ".omega", "gateway-dedupe.json.lock"),
    /** What a second copy of this bot does when it runs message `id`: it records it in the store both copies use. */
    claimAsSecondCopy: (id: number) =>
      createFsGatewayDedupeStore(
        { OMEGA_HOME: join(root, "home", ".omega") },
        { scope: "telegram:1" },
      ).claim(`telegram:42:${id * 10}`),
    /** Trusts the bot's directory: the shell tool runs nothing in one that is not trusted. */
    trust: () =>
      execFileSync(
        process.execPath,
        [cli, "chat", "--backend", "echo", "--trust-directory", "trusted"],
        { cwd: join(root, "bot"), env, input: "/exit\n", stdio: ["pipe", "ignore", "ignore"] },
      ),
    message: (id: number, text: string, from = 42) => {
      pending.push({ id, text, from });
      for (const res of held.splice(0)) json(res, { ok: true, result: [] });
    },
    async start(...options: string[]) {
      const bot = spawn(
        process.execPath,
        [
          "--import",
          preload,
          cli,
          "gateway",
          "--platform",
          "telegram",
          "--allow",
          "42,43",
          "--backend",
          "gateway",
          ...options,
        ],
        {
          cwd: join(root, "bot"),
          stdio: ["ignore", "pipe", "pipe"],
          env,
        },
      );
      bots.push(bot);
      let output = "";
      for (const stream of [bot.stdout!, bot.stderr!])
        stream.setEncoding("utf8").on("data", (chunk: string) => {
          output += chunk;
          signal.changed();
        });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
        bot.once("exit", (code, name) => {
          done({ code, signal: name });
          signal.changed();
        }),
      );
      await signal.until(
        "the live line, or an exit before it",
        () => output.includes("live on telegram") || bot.exitCode !== null,
      );
      if (bot.exitCode !== null)
        throw new Error(`the bot did not start (exit ${bot.exitCode}):\n${output}`);
      return {
        output: () => output,
        kill: (name: NodeJS.Signals) => bot.kill(name),
        /** The exit, or "still running" once the bound passed. */
        async exit(boundMs = EXIT_BOUND_MS) {
          let timer: NodeJS.Timeout | undefined;
          const bound = new Promise<"still running">((done) => {
            timer = setTimeout(() => done("still running"), boundMs);
          });
          try {
            return await Promise.race([exited, bound]);
          } finally {
            clearTimeout(timer);
          }
        },
      };
    },
    async close() {
      for (const pid of (await mcpPids()).filter(alive)) process.kill(pid, "SIGKILL");
      await Promise.all(
        bots.map((bot) =>
          bot.exitCode !== null || bot.signalCode !== null
            ? undefined
            : new Promise((done) => {
                bot.once("exit", done);
                bot.kill("SIGKILL");
              }),
        ),
      );
      for (const server of [telegram, endpoint]) {
        server.closeAllConnections();
        server.close();
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("omega gateway on SIGTERM and SIGINT", () => {
  let world: Awaited<ReturnType<typeof startWorld>> | undefined;
  afterEach(async () => {
    await world?.close();
    world = undefined;
  });

  it("answers the running message, confirms it to Telegram and leaves a later one for the next start", {
    timeout: 180_000,
  }, async () => {
    const w = (world = await startWorld());
    w.message(1, "one");
    const bot = await w.start();
    await w.until("the first model call", () => w.asked.length === 1);
    bot.kill("SIGTERM");
    await w.until("the stopping line", () =>
      bot.output().includes("stopping: the message being answered has up to 5 s"),
    );
    w.message(2, "two");
    w.model.waiting.shift()!();
    expect(await bot.exit()).toEqual({ code: 0, signal: null });
    expect(bot.output()).toMatch(/↳ replied to 42\n\nomega gateway — stopped\.\n$/);
    expect(bot.output()).not.toContain("✗");
    expect(w.sent).toEqual(["re:one"]);
    expect(w.pending.map(({ id }) => id)).toEqual([2]);

    w.model.answers = true;
    const next = await w.start();
    await w.until("the second answer", () => w.sent.length === 2 && w.pending.length === 0);
    expect(w.sent).toEqual(["re:one", "re:two"]);
    next.kill("SIGTERM");
    expect(await next.exit()).toEqual({ code: 0, signal: null });
  });

  it("cuts off a turn that does not finish, says so, sends nothing for it and exits; the next start answers every message once", {
    timeout: 180_000,
  }, async () => {
    const w = (world = await startWorld());
    w.message(1, "one");
    w.message(2, "two");
    w.message(3, "six");
    const bot = await w.start();
    await w.until("the first model call", () => w.asked.length === 1);
    const at = performance.now();
    bot.kill("SIGTERM");
    expect(await bot.exit()).toEqual({ code: 0, signal: null });
    expect(performance.now() - at).toBeLessThan(7_000); // 5 s for the turn, and no wait for replies that cannot come
    expect(bot.output()).toContain(
      "✗ messages left without a reply: 1 cut off, 2 not run\n\nomega gateway — stopped.\n",
    );
    expect(bot.output()).not.toContain("replied to");
    expect(w.sent).toEqual([]);
    expect(w.pending.map(({ id }) => id)).toEqual([1, 2, 3]);

    w.model.answers = true;
    const next = await w.start();
    await w.until("every answer", () => w.sent.length === 3 && w.pending.length === 0);
    expect(w.sent).toEqual(["re:one", "re:two", "re:six"]);
    next.kill("SIGTERM");
    expect(await next.exit()).toEqual({ code: 0, signal: null });
  });

  it.each(["SIGTERM", "SIGINT"] as const)(
    "stops an idle bot on %s without waiting for the poll Telegram holds open",
    { timeout: 120_000 },
    async (name) => {
      const w = (world = await startWorld());
      const bot = await w.start();
      await w.until("a held poll", () => w.held.length === 1);
      bot.kill(name);
      expect(await bot.exit()).toEqual({ code: 0, signal: null });
      expect(bot.output()).toMatch(/Ctrl-C to stop\.\n\nomega gateway — stopped\.\n$/);
    },
  );

  it("exits at once on a second signal", { timeout: 120_000 }, async () => {
    const w = (world = await startWorld());
    w.message(1, "one");
    const bot = await w.start();
    await w.until("the model call", () => w.asked.length === 1);
    bot.kill("SIGINT");
    await w.until("the stopping line", () =>
      bot.output().includes("Signal again to stop at once."),
    );
    bot.kill("SIGINT");
    const at = performance.now();
    expect(await bot.exit()).toEqual({ code: null, signal: "SIGINT" });
    expect(performance.now() - at).toBeLessThan(4_000); // the running message had 5 s
    expect(bot.output()).not.toContain("omega gateway — stopped.");
    expect(w.sent).toEqual([]);
    expect(w.pending.map(({ id }) => id)).toEqual([1]);

    // The message had no reply, so its record is gone and it runs again.
    w.model.answers = true;
    const next = await w.start();
    await w.until("the reply after the restart", () => w.pending.length === 0);
    expect(w.sent).toEqual(["re:one"]);
    expect(next.output()).not.toContain("already handled");
    next.kill("SIGTERM");
    expect(await next.exit()).toEqual({ code: 0, signal: null });
  });

  it.skipIf(process.platform === "win32")(
    "leaves no command of a tool running after a second signal, and does not touch another process",
    { timeout: 120_000 },
    async () => {
      const w = (world = await startWorld());
      // The process id makes the two commands of this test its own.
      const [tool, other] = [`300.${process.pid}3`, `300.${process.pid}4`];
      w.trust();
      w.model.command = `sleep ${tool}`;
      const bot = await w.start("--dangerously-allow-all-tools"); // nobody can approve a command in a chat
      const neighbour = spawn("sleep", [other], { detached: true, stdio: "ignore" });
      try {
        w.message(1, "one");
        await expect.poll(() => sleeping(tool), { timeout: SEEN_BOUND_MS }).toBe(1);
        bot.kill("SIGINT");
        await w.until("the stopping line", () => bot.output().includes("Signal again"));
        bot.kill("SIGTERM");
        expect(await bot.exit()).toEqual({ code: null, signal: "SIGTERM" });
        expect([sleeping(tool), sleeping(other)]).toEqual([0, 1]);
      } finally {
        neighbour.kill("SIGKILL");
      }
    },
  );

  it("exits when an MCP server ignores SIGTERM, and leaves no server behind", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld("deaf"));
    w.model.answers = true;
    w.message(1, "one");
    const bot = await w.start();
    await w.until("the answer", () => w.sent.length === 1);
    const servers = await w.mcpPids();
    expect(servers.filter(alive)).toHaveLength(1);
    bot.kill("SIGTERM");
    expect(await bot.exit(12_000)).toEqual({ code: 0, signal: null });
    expect(servers.filter(alive)).toEqual([]);
  });

  it.each([
    ["ignores SIGTERM", "deaf", 1],
    ["never answers", "silent", 2],
  ] as const)(
    "leaves no MCP server behind after a second signal when one %s",
    { timeout: 120_000 },
    async (_name, mode, servers) => {
      const w = (world = await startWorld(mode));
      const bot = await w.start();
      w.message(1, "one", mode === "silent" ? 43 : 42);
      await expect
        .poll(async () => (await w.mcpPids()).length, { timeout: SEEN_BOUND_MS })
        .toBe(servers);
      if (mode === "deaf") await w.until("the model call", () => w.asked.length === 1);
      bot.kill("SIGTERM");
      await w.until("the stopping line", () => bot.output().includes("Signal again"));
      bot.kill("SIGINT");
      expect(await bot.exit(8_000)).toEqual({ code: null, signal: "SIGINT" });
      expect((await w.mcpPids()).filter(alive)).toEqual([]);
      expect(w.pending.map(({ id }) => id)).toEqual([1]);
    },
  );

  it("exits while a new session waits for an MCP server that never answers, and leaves no server behind", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld("silent"));
    const bot = await w.start();
    w.message(1, "one", 43);
    await expect.poll(async () => (await w.mcpPids()).length, { timeout: SEEN_BOUND_MS }).toBe(2);
    bot.kill("SIGTERM");
    expect(await bot.exit(12_000)).toEqual({ code: 0, signal: null });
    expect(bot.output()).toContain("✗ messages left without a reply: 1 cut off\n");
    expect((await w.mcpPids()).filter(alive)).toEqual([]);
    expect(w.pending.map(({ id }) => id)).toEqual([1]);
  });

  it("does not confirm a reply Telegram never accepted, and does not wait for it", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld());
    w.model.answers = true;
    w.holdSends.on = true;
    w.message(1, "one");
    const bot = await w.start();
    await w.until("the reply on its way", () => w.sent.length === 1);
    bot.kill("SIGTERM");
    expect(await bot.exit()).toEqual({ code: 0, signal: null });
    expect(bot.output()).toContain(
      "✗ messages left without a reply: 1 answered but not delivered\n",
    );
    expect(w.pending.map(({ id }) => id)).toEqual([1]);

    w.holdSends.on = false;
    const next = await w.start();
    await w.until(
      "the reply after the restart",
      () => w.sent.length === 2 && w.pending.length === 0,
    );
    expect(next.output()).not.toContain("already handled");
    next.kill("SIGTERM");
    expect(await next.exit()).toEqual({ code: 0, signal: null });
  });

  it.each([100, 300, 600])(
    "answers once when Telegram accepts a reply %i ms into the last confirmation",
    { timeout: 180_000 },
    async (acceptAfterMs) => {
      const w = (world = await startWorld());
      w.model.answers = true;
      w.holdSends.on = true;
      w.lastConfirmation.acceptAfterMs = acceptAfterMs;
      w.message(1, "one");
      w.message(2, "two");
      const bot = await w.start();
      await w.until("both replies on their way", () => w.holdSends.waiting.length === 2);
      bot.kill("SIGTERM");
      await new Promise((done) => setTimeout(done, 500));
      w.holdSends.waiting.shift()!(); // the first is accepted in time, so the stop has something to confirm
      expect(await bot.exit()).toEqual({ code: 0, signal: null });
      expect(w.lastConfirmation.seen).toBe(1);
      expect(bot.output()).not.toContain("✗");
      expect(w.holdSends.waiting).toEqual([]);

      w.holdSends.on = false;
      w.lastConfirmation.acceptAfterMs = undefined;
      const next = await w.start();
      await w.until("both messages settled", () => w.pending.length === 0);
      expect(w.sent).toEqual(["re:one", "re:two"]);
      next.kill("SIGTERM");
      expect(await next.exit()).toEqual({ code: 0, signal: null });
    },
  );

  it("still exits within 10 seconds when a lock was left behind on its record of messages", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld());
    w.message(1, "one");
    w.message(2, "two");
    const bot = await w.start();
    await w.until("the first model call", () => w.asked.length === 1);
    await writeFile(w.recordLock, "abandoned");
    const at = performance.now();
    bot.kill("SIGTERM");
    expect(await bot.exit()).toEqual({ code: 0, signal: null });
    expect(performance.now() - at).toBeLessThan(8_000); // 5 s for the turn, 1 s for the lock
    expect(bot.output()).toContain("gateway dedupe store lock");
  });

  it.skipIf(process.platform === "win32").each([
    ["paused from 1 s to 10.5 s into the stop", ["SIGTERM"], 1_000, 9_500],
    ["paused from just before the 5 s limit", ["SIGTERM"], 4_900, 4_500],
    ["paused right after a second signal", ["SIGTERM", "SIGINT"], 0, 6_000],
  ] as const)(
    "keeps the message being answered when the bot is %s",
    { timeout: 180_000 },
    async (_name, signals, after, pause) => {
      const w = (world = await startWorld());
      w.message(1, "one");
      const bot = await w.start();
      await w.until("the model call", () => w.asked.length === 1);
      for (const name of signals) {
        bot.kill(name);
        await w.until("the stopping line", () => bot.output().includes("Signal again"));
      }
      await new Promise((done) => setTimeout(done, after));
      bot.kill("SIGSTOP");
      await new Promise((done) => setTimeout(done, pause));
      bot.kill("SIGCONT");
      expect(await bot.exit()).toEqual(
        signals.length === 1 ? { code: 0, signal: null } : { code: null, signal: "SIGINT" },
      );
      if (signals.length === 1)
        expect(bot.output()).toContain("✗ messages left without a reply: 1 cut off\n");
      expect(w.sent).toEqual([]);

      w.model.answers = true;
      const next = await w.start();
      await w.until("the message settled", () => w.pending.length === 0);
      expect(w.sent).toEqual(["re:one"]);
      next.kill("SIGTERM");
      expect(await next.exit()).toEqual({ code: 0, signal: null });
    },
  );

  it("keeps the message when its answer is so large that both limits pass before it is worked through", {
    timeout: 240_000,
  }, async () => {
    const w = (world = await startWorld());
    w.model.padding = " word".repeat(1_600_000); // 8 MB: over 10 s of work that lets no timer run
    w.message(1, "one");
    const bot = await w.start();
    await w.until("the model call", () => w.asked.length === 1);
    bot.kill("SIGTERM");
    await w.until("the stopping line", () => bot.output().includes("Signal again"));
    w.model.waiting.shift()!();
    expect(await bot.exit(90_000)).toEqual({ code: 0, signal: null });

    w.model.padding = "";
    w.model.answers = true;
    const next = await w.start();
    await w.until("the message settled", () => w.pending.length === 0);
    expect(w.sent.some((text) => text.startsWith("re:one"))).toBe(true);
    expect(next.output()).not.toContain("already handled");
    next.kill("SIGTERM");
    expect(await next.exit()).toEqual({ code: 0, signal: null });
  });

  it("ends an MCP server that ignores SIGTERM when an idle bot gets a second signal", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld("deaf"));
    const bot = await w.start();
    await w.until("a held poll", () => w.held.length === 1);
    expect((await w.mcpPids()).filter(alive)).toHaveLength(1);
    bot.kill("SIGINT");
    await w.until("the last line", () => bot.output().includes("omega gateway — stopped."));
    bot.kill("SIGINT");
    expect(await bot.exit(8_000)).toEqual({ code: null, signal: "SIGINT" });
    expect((await w.mcpPids()).filter(alive)).toEqual([]);
  });

  it("leaves a message alone that a second copy of the bot already ran", {
    timeout: 180_000,
  }, async () => {
    const w = (world = await startWorld());
    w.message(1, "one");
    w.message(2, "two");
    const bot = await w.start();
    await w.until("the first model call", () => w.asked.length === 1);
    expect(w.claimAsSecondCopy(2)).toBe(true); // while it waits here behind the first
    bot.kill("SIGTERM");
    expect(await bot.exit()).toEqual({ code: 0, signal: null });
    expect(bot.output()).toContain("1 cut off, 1 not run");

    w.model.answers = true;
    const next = await w.start();
    await w.until("both messages settled", () => w.pending.length === 0);
    expect(next.output()).toContain("skipped a message from 42 that was already handled");
    expect(w.sent).toEqual(["re:one"]);
    next.kill("SIGTERM");
    expect(await next.exit()).toEqual({ code: 0, signal: null });
  });
});
