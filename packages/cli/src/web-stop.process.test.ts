import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
  const baseUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
  const root = await mkdtemp(join(tmpdir(), "omega-web-stop-"));
  await Promise.all([mkdir(join(root, "work")), mkdir(join(root, "home"))]);
  const tokenFile = join(root, "token");
  let web: ChildProcess | undefined;
  return {
    calls,
    model,
    until: signal.until,
    async start() {
      const child = (web = spawn(
        process.execPath,
        [cli, "web", "--backend", "gateway", "--port", "0", "--token-file", tokenFile],
        {
          cwd: join(root, "work"),
          stdio: ["ignore", "pipe", "pipe"],
          env: {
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
          },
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
            "  · stopping: the request being answered has up to 5 s to finish. Signal again to stop at once.\n",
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
      web.output().includes("Signal again to stop at once."),
    );
    web.kill("SIGINT");
    expect(await web.exit()).toEqual({ code: null, signal: "SIGINT" });
    expect(web.output()).not.toContain("omega web — stopped.");
    expect(await pending).toBe("dropped");
  });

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
