import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The built command and a model stub on 127.0.0.1, with real sockets and signals. */
const cli = resolve(import.meta.dirname, "../dist/index.js");
const SEEN_BOUND_MS = 60_000;
/** Longer than the time a running turn gets plus the time its answer gets; far shorter than the stub holds a call. */
const EXIT_BOUND_MS = 20_000;
const CUT_OFF = "omega web is stopping, so this request was cancelled";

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
          if (!check()) return;
          clearTimeout(timer);
          waiting.delete(wake);
          done();
        };
        waiting.add(wake);
        wake();
      }),
  };
}

const chunk = (res: ServerResponse, delta: object, finish: string | null = null): void => {
  res.write(
    `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", model: "my-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
  );
};

type Answer = (res: ServerResponse, streams: boolean) => void;

/** A whole answer, in the form the call asked for. */
const whole =
  (content: string): Answer =>
  (res, streams) => {
    if (streams) {
      if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream" });
      chunk(res, { role: "assistant", content });
      chunk(res, {}, "stop");
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "r",
        object: "chat.completion",
        model: "my-model",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  };

/** A call for the shell tool to run `command`, in the form the call asked for. */
const runs =
  (command: string): Answer =>
  (res, streams) => {
    const call = {
      id: "call_1",
      type: "function",
      function: { name: "shell", arguments: JSON.stringify({ command }) },
    };
    if (streams) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk(res, { role: "assistant", tool_calls: [{ index: 0, ...call }] });
      chunk(res, {}, "tool_calls");
      res.end("data: [DONE]\n\n");
      return;
    }
    const message = { role: "assistant", content: null, tool_calls: [call] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "r",
        object: "chat.completion",
        model: "my-model",
        choices: [{ index: 0, message, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  };

/** How many processes run `sleep <seconds>`. */
const sleeping = (seconds: string): number =>
  execFileSync("ps", ["-axo", "command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.trim() === `sleep ${seconds}`).length;

async function startWorld() {
  const signal = createSignal();
  const calls: Array<{ res: ServerResponse; streams: boolean; open: boolean }> = [];
  const model: { onCall: Answer | undefined } = { onCall: undefined };
  const endpoint: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => {
      body += String(part);
    });
    req.on("end", () => {
      if (req.method !== "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "my-model" }] }));
        return;
      }
      const call = {
        res,
        // A recording is sent as a form, not as JSON.
        streams:
          req.url !== "/v1/audio/transcriptions" &&
          (JSON.parse(body) as { stream?: boolean }).stream === true,
        open: true,
      };
      res.on("close", () => {
        call.open = false;
        signal.changed();
      });
      calls.push(call);
      model.onCall?.(res, call.streams);
      signal.changed();
    });
  });
  await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
  const root = await mkdtemp(join(tmpdir(), "omega-web-stop-"));
  await Promise.all([mkdir(join(root, "work")), mkdir(join(root, "home"))]);
  const tokenFile = join(root, "token");
  const baseUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
  const env = {
    PATH: process.env.PATH,
    HOME: join(root, "home"),
    OMEGA_HOME: join(root, "home", ".omega"),
    TMPDIR: root,
    OMEGA_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    OMEGA_MODEL_BASE_URL: baseUrl,
    OMEGA_MODEL: "my-model",
    OMEGA_MODEL_API_KEY: "stub",
    OMEGA_SPEECH_BASE_URL: baseUrl,
    OMEGA_SPEECH_API_KEY: "stub",
  };
  let web: ChildProcess | undefined;
  return {
    calls,
    model,
    until: signal.until,
    /** Trusts the work directory: the shell tool runs nothing in one that is not trusted. */
    trust: () =>
      execFileSync(
        process.execPath,
        [cli, "chat", "--backend", "echo", "--trust-directory", "trusted"],
        { cwd: join(root, "work"), env, input: "/exit\n", stdio: ["pipe", "ignore", "ignore"] },
      ),
    async start() {
      const child = (web = spawn(
        process.execPath,
        [cli, "web", "--backend", "gateway", "--port", "0", "--token-file", tokenFile],
        {
          cwd: join(root, "work"),
          stdio: ["ignore", "pipe", "pipe"],
          env,
        },
      ));
      let output = "";
      for (const stream of [child.stdout!, child.stderr!])
        stream.setEncoding("utf8").on("data", (part: string) => {
          output += part;
          signal.changed();
        });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
        child.once("exit", (code, name) => {
          done({ code, signal: name });
          signal.changed();
        }),
      );
      await signal.until(
        "the address, or an exit before it",
        () => output.includes("it was written to") || child.exitCode !== null,
      );
      const url = /running at (http:\/\/\S+)/u.exec(output)?.[1];
      if (url === undefined) throw new Error(`omega web did not start:\n${output}`);
      const token = (await readFile(tokenFile, "utf8")).trim();
      const login = await fetch(`${url}/?token=${token}`, { redirect: "manual" });
      const session = /#s=(.+)$/u.exec(login.headers.get("location") ?? "")![1]!;
      return {
        output: () => output,
        kill: (name: NodeJS.Signals) => child.kill(name),
        post: (route: string, body: unknown) =>
          fetch(`${url}${route}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-omega-web-session": session },
            body: JSON.stringify(body),
          }),
        /** The exit, or "still running" once the bound passed. */
        async exit() {
          let timer: NodeJS.Timeout | undefined;
          const bound = new Promise<"still running">((done) => {
            timer = setTimeout(() => done("still running"), EXIT_BOUND_MS);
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
      const child = web;
      if (child !== undefined && child.exitCode === null && child.signalCode === null)
        await new Promise((done) => {
          child.once("exit", done);
          child.kill("SIGKILL");
        });
      endpoint.closeAllConnections();
      endpoint.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("omega web on SIGTERM and SIGINT", () => {
  let world: Awaited<ReturnType<typeof startWorld>> | undefined;
  afterEach(async () => {
    await world?.close();
    world = undefined;
  });

  it.each(["/api/chat", "/api/chat/stream"])(
    "lets the request %s is answering finish, then exits",
    { timeout: 120_000 },
    async (route) => {
      const w = (world = await startWorld());
      const web = await w.start();
      const pending = web.post(route, { message: "hello there" }).then((answer) => answer.text());
      await w.until("the model call", () => w.calls.length === 1);
      web.kill("SIGTERM");
      await w.until("the stopping line", () =>
        web
          .output()
          .includes(
            "  · stopping: the request being answered has up to 5 s to finish. Signal again to stop without waiting.\n",
          ),
      );
      w.model.onCall = whole("CONFIRMED");
      whole("the whole answer")(w.calls[0]!.res, w.calls[0]!.streams);
      expect(await pending).toContain("the whole answer");
      expect(await web.exit()).toEqual({ code: 0, signal: null });
      expect(web.output()).toMatch(/\n\nomega web — stopped\.\n$/);
      expect(web.output()).not.toContain("✗");
    },
  );

  it("lets a recording that is being transcribed finish, then exits", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld());
    const web = await w.start();
    const pending = web.post("/api/speech/transcribe", { audio: "AQID", mimeType: "audio/webm" });
    await w.until("the transcription call", () => w.calls.length === 1);
    web.kill("SIGTERM");
    await w.until("the stopping line", () =>
      web.output().includes("  · stopping: the request being answered has up to 5 s to finish."),
    );
    const { res } = w.calls[0]!;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: "spoken words" }));
    const answer = await pending;
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ text: "spoken words" });
    expect(await web.exit()).toEqual({ code: 0, signal: null });
    expect(web.output()).toMatch(/\n\nomega web — stopped\.\n$/);
    expect(web.output()).not.toContain("✗");
  });

  it("cuts off a stream that does not finish: the caller gets the reason, and the model call ends", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld());
    const web = await w.start();
    w.model.onCall = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk(res, { role: "assistant", content: "the first half " });
    };
    const pending = web.post("/api/chat/stream", { message: "hello there" });
    await w.until("the model call", () => w.calls.length === 1);
    web.kill("SIGTERM");
    // The text so far had not been checked yet, so it is not sent: the answer is a status, not a stream.
    const answer = await pending;
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ error: CUT_OFF });
    expect(await web.exit()).toEqual({ code: 0, signal: null });
    expect(web.output()).toContain(
      "  ✗ requests left without a full answer: 1 cut off\n\nomega web — stopped.\n",
    );
    await w.until("the end of the model call", () => !w.calls[0]!.open);
    expect(w.calls).toHaveLength(1);
  });

  it.each([
    ["/api/chat", { message: "hello there" }],
    ["/api/eval", { cases: [{ input: "one" }, { input: "two" }] }],
    ["/api/speech/transcribe", { audio: "AQID", mimeType: "audio/webm" }],
  ])(
    "answers 503 on %s when the model does not finish",
    { timeout: 120_000 },
    async (route, body) => {
      const w = (world = await startWorld());
      const web = await w.start();
      const pending = web.post(route, body);
      await w.until("the model call", () => w.calls.length === 1);
      web.kill("SIGINT");
      const answer = await pending;
      expect(answer.status).toBe(503);
      expect(await answer.json()).toEqual({ error: CUT_OFF });
      expect(await web.exit()).toEqual({ code: 0, signal: null });
      expect(web.output()).toContain("  ✗ requests left without a full answer: 1 cut off\n");
      expect(w.calls).toHaveLength(1);
    },
  );

  it("does not wait for the time a rate-limited endpoint asked for", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld());
    const web = await w.start();
    w.model.onCall = (res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "50" });
      res.end(JSON.stringify({ error: { message: "slow down" } }));
    };
    const pending = web.post("/api/chat", { message: "hello there" });
    await w.until("the model call", () => w.calls.length > 0);
    web.kill("SIGTERM");
    await (await pending).text();
    expect(await web.exit()).toEqual({ code: 0, signal: null });
  });

  it("exits at once on a second signal", { timeout: 120_000 }, async () => {
    const w = (world = await startWorld());
    const web = await w.start();
    const pending = web.post("/api/chat", { message: "hello there" }).catch(() => "dropped");
    await w.until("the model call", () => w.calls.length === 1);
    web.kill("SIGINT");
    await w.until("the stopping line", () =>
      web.output().includes("Signal again to stop without waiting."),
    );
    web.kill("SIGINT");
    expect(await web.exit()).toEqual({ code: null, signal: "SIGINT" });
    expect(web.output()).not.toContain("omega web — stopped.");
    expect(await pending).toBe("dropped");
  });

  it("exits within a second on a second signal while it works on a large answer", {
    timeout: 120_000,
  }, async () => {
    const w = (world = await startWorld());
    const web = await w.start();
    const pending = web.post("/api/chat", { message: "hello there" }).catch(() => "dropped");
    await w.until("the model call", () => w.calls.length === 1);
    web.kill("SIGTERM");
    await w.until("the stopping line", () => web.output().includes("Signal again"));
    const call = w.calls[0]!;
    const sent = new Promise((done) => call.res.once("finish", done));
    whole("word ".repeat(1_600_000))(call.res, call.streams); // 8 MB: about 15 s of work that lets no handler run
    await sent;
    await new Promise((done) => setTimeout(done, 1_000));
    const at = performance.now();
    web.kill("SIGINT");
    expect(await web.exit()).toEqual({ code: null, signal: "SIGINT" });
    expect(performance.now() - at).toBeLessThan(1_000);
    expect(await pending).toBe("dropped");
  });

  it.skipIf(process.platform === "win32").each([
    ["one signal", ["SIGTERM"], { code: 0, signal: null }],
    ["SIGTERM after SIGINT", ["SIGINT", "SIGTERM"], { code: null, signal: "SIGTERM" }],
    ["SIGINT after SIGTERM", ["SIGTERM", "SIGINT"], { code: null, signal: "SIGINT" }],
  ] as const)(
    "leaves no command of a tool running after %s, and does not touch another process",
    { timeout: 120_000 },
    async (_name, signals, exit) => {
      const w = (world = await startWorld());
      // The process id makes the two commands of this test its own.
      const [tool, other] = [`300.${process.pid}1`, `300.${process.pid}2`];
      w.trust();
      w.model.onCall = runs(`sleep ${tool}`);
      const web = await w.start();
      const neighbour = spawn("sleep", [other], { detached: true, stdio: "ignore" });
      try {
        const pending = web.post("/api/chat", { message: "run it" }).then(
          (answer) => answer.status,
          () => "dropped",
        );
        await vi.waitFor(() => expect(sleeping(tool)).toBe(1), {
          timeout: SEEN_BOUND_MS,
          interval: 100,
        });
        for (const name of signals) {
          web.kill(name);
          await w.until("the stopping line", () => web.output().includes("Signal again"));
        }
        expect(await web.exit()).toEqual(exit);
        expect([sleeping(tool), sleeping(other)]).toEqual([0, 1]);
        expect(await pending).toBe(signals.length === 1 ? 503 : "dropped");
      } finally {
        neighbour.kill("SIGKILL");
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    [
      "a background process that ignores SIGTERM",
      (id: string) => `(trap "" TERM; exec sleep ${id}1) & sleep ${id}2`,
      2,
    ],
    ["what an ended command left behind", (id: string) => `sleep ${id}1 > /dev/null 2>&1 &`, 1],
    [
      "a command that ignores SIGTERM",
      (id: string) => `trap "" TERM; sleep ${id}1; sleep ${id}2`,
      1,
    ],
  ] as const)(
    "ends %s on a second signal, however soon a third one follows",
    { timeout: 120_000 },
    async (_name, command, count) => {
      const w = (world = await startWorld());
      const id = `301.${process.pid}`;
      const running = (): number => sleeping(`${id}1`) + sleeping(`${id}2`);
      w.trust();
      for (const third of [false, true]) {
        const seen = w.calls.length;
        w.model.onCall = (res, streams) => {
          if (w.calls.length === seen + 1) runs(command(id))(res, streams); // the call after it is not answered
        };
        const web = await w.start();
        const pending = web.post("/api/chat", { message: "run it" }).catch(() => "dropped");
        await vi.waitFor(() => expect(running()).toBe(count), {
          timeout: SEEN_BOUND_MS,
          interval: 100,
        });
        if (count === 1 && command(id).endsWith("&"))
          await w.until("the next model call", () => w.calls.length === seen + 2);
        web.kill("SIGINT");
        await w.until("the stopping line", () => web.output().includes("Signal again"));
        web.kill("SIGTERM");
        if (third) web.kill("SIGINT");
        expect((await web.exit()) as object).toMatchObject({ code: null });
        await vi.waitFor(() => expect(running()).toBe(0), { timeout: 1_000 });
        expect(await pending).toBe("dropped");
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "exits soon on a second signal after it cut off several commands with a large output",
    { timeout: 120_000 },
    async () => {
      const w = (world = await startWorld());
      const seconds = `302.${process.pid}`;
      w.trust();
      w.model.onCall = runs(`yes "a line of output" | head -c 10000000; sleep ${seconds}`);
      const web = await w.start();
      const pending = Array.from({ length: 5 }, () =>
        web.post("/api/chat", { message: "run it" }).catch(() => "dropped"),
      );
      await vi.waitFor(() => expect(sleeping(seconds)).toBe(5), {
        timeout: SEEN_BOUND_MS,
        interval: 100,
      });
      web.kill("SIGINT");
      await vi.waitFor(() => expect(sleeping(seconds)).toBe(0), {
        timeout: SEEN_BOUND_MS,
        interval: 20,
      });
      const at = performance.now();
      web.kill("SIGTERM"); // the outputs alone are over 6 s of work that lets no handler run
      expect(await web.exit()).toEqual({ code: null, signal: "SIGTERM" });
      expect(performance.now() - at).toBeLessThan(3_000);
      await Promise.all(pending);
    },
  );

  it.each(["SIGTERM", "SIGINT"] as const)(
    "stops with nothing running on %s",
    { timeout: 120_000 },
    async (name) => {
      const w = (world = await startWorld());
      const web = await w.start();
      web.kill(name);
      expect(await web.exit()).toEqual({ code: 0, signal: null });
      await w.until("the stopped line", () => web.output().endsWith("\n\nomega web — stopped.\n"));
      expect(web.output()).not.toContain("stopping");
    },
  );
});
