import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  OmegaSpeechProvider,
  OmegaSpeechTranscribeInput,
} from "@omega/core";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createWebChatServer, webCommand, type WebChatServerHandle } from "./web-command.js";
import { WEB_STOP_TURN_MS } from "./web-turns.js";

/** A model that answers only when its call is cancelled. */
function waitingModel(): {
  readonly provider: ModelProvider;
  readonly called: Promise<void>;
  readonly calls: () => number;
} {
  let started!: () => void;
  let calls = 0;
  const called = new Promise<void>((resolve) => {
    started = resolve;
  });
  return {
    called,
    calls: () => calls,
    provider: {
      id: "waiting-fixture",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        calls += 1;
        started();
        return new Promise<ModelResponse>((_resolve, reject) => {
          request.signal?.addEventListener("abort", () =>
            reject(new Error("the call was cancelled")),
          );
        });
      },
    },
  };
}

/** A speech provider whose one call the test ends: `fail` it, or cancel it through its signal. */
function waitingSpeech(): {
  readonly provider: OmegaSpeechProvider;
  readonly called: Promise<OmegaSpeechTranscribeInput>;
  readonly fail: (error: Error) => void;
} {
  let started!: (input: OmegaSpeechTranscribeInput) => void;
  let fail!: (error: Error) => void;
  const called = new Promise<OmegaSpeechTranscribeInput>((resolve) => {
    started = resolve;
  });
  const result = new Promise<never>((_resolve, reject) => {
    fail = reject;
  });
  return {
    called,
    fail,
    provider: {
      id: "waiting-speech",
      supports: ["audio", "text"],
      transcribe(input) {
        input.signal?.addEventListener("abort", () => fail(new Error("the call was cancelled")));
        started(input);
        return result;
      },
      synthesize: () => Promise.reject(new Error("not used")),
    },
  };
}

const RECORDING = { audio: "AQID", mimeType: "audio/webm" };

const post = (handle: WebChatServerHandle, route: string, body: unknown): Promise<Response> =>
  fetch(`${handle.url}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: handle.cookie },
    body: JSON.stringify(body),
  });

describe("omega web: stopping while a request is running", () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  it.each([
    ["/api/chat", { message: "hello there" }],
    ["/api/eval", { cases: [{ input: "one" }, { input: "two" }, { input: "three" }] }],
  ])(
    "cancels the model call of POST %s, answers 503 and runs nothing more",
    async (route, body) => {
      const model = waitingModel();
      const handle = await createWebChatServer({ provider: model.provider });
      const pending = post(handle, route, body);
      await model.called;
      expect(handle.runningRequests()).toBe(1);
      await handle.close();
      const answer = await pending;
      expect(answer.status).toBe(503);
      expect(await answer.json()).toEqual({
        error: "omega web is stopping, so this request was cancelled",
      });
      expect(model.calls()).toBe(1);
    },
  );

  it("cancels a transcription that does not finish and answers 503", async () => {
    const speech = waitingSpeech();
    const handle = await createWebChatServer({ backend: "echo", speechProvider: speech.provider });
    const pending = post(handle, "/api/speech/transcribe", RECORDING);
    const { signal } = await speech.called;
    expect(handle.runningRequests()).toBe(1);
    expect(await handle.close()).toBe(1);
    expect(signal?.aborted).toBe(true);
    const answer = await pending;
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({
      error: "omega web is stopping, so this request was cancelled",
    });
  });

  it("a transcription that fails by itself while the server stops keeps its own error", async () => {
    const speech = waitingSpeech();
    const handle = await createWebChatServer({ backend: "echo", speechProvider: speech.provider });
    const pending = post(handle, "/api/speech/transcribe", RECORDING);
    await speech.called;
    const closed = handle.close(WEB_STOP_TURN_MS);
    speech.fail(new Error("the recording is too short"));
    const answer = await pending;
    expect(answer.status).toBe(502);
    expect(await answer.json()).toEqual({ error: "the recording is too short" });
    expect(await closed).toBe(0);
  });

  it("ends an open stream with the reason", async () => {
    const model = waitingModel();
    const handle = await createWebChatServer({ provider: model.provider });
    const pending = post(handle, "/api/chat/stream", { message: "hello there" }).then((answer) =>
      answer.text(),
    );
    await model.called;
    await handle.close();
    expect(await pending).toContain("omega web is stopping, so this request was cancelled");
  });

  it("a stop signal during a wait for a rate limit ends the command and sends the endpoint nothing more", async () => {
    let requests = 0;
    const endpoint = createServer((req, res) => {
      requests += 1;
      req.resume();
      res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: { message: "slow down" } }));
    });
    servers.push(endpoint);
    await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
    const { env, stdout, stderr } = process;
    const saved = {
      base: env.OMEGA_MODEL_BASE_URL,
      model: env.OMEGA_MODEL,
      out: stdout.write,
      err: stderr.write,
      tty: Object.getOwnPropertyDescriptor(stdout, "isTTY"),
    };
    const before = process.listeners("SIGTERM");
    let out = "";
    let err = "";
    env.OMEGA_MODEL_BASE_URL = `http://127.0.0.1:${String((endpoint.address() as AddressInfo).port)}/v1`;
    env.OMEGA_MODEL = "limited";
    Object.defineProperty(stdout, "isTTY", { value: true, configurable: true });
    stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof stdout.write;
    stderr.write = ((chunk: string | Uint8Array) => {
      err += String(chunk);
      return true;
    }) as typeof stderr.write;
    try {
      const done = webCommand(["--backend", "gateway", "--port", "0"]);
      await expect.poll(() => out, { timeout: 20_000 }).toContain("running at");
      const printed = /running at (\S+)/.exec(out)![1]!;
      const session = /#s=(.+)$/.exec(
        (await fetch(printed, { redirect: "manual" })).headers.get("location") ?? "",
      )![1]!;
      const pending = fetch(`${new URL(printed).origin}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-omega-web-session": session },
        body: JSON.stringify({ message: "hello there" }),
      });
      await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThan(0);
      const stoppedAt = Date.now();
      for (const listener of process
        .listeners("SIGTERM")
        .filter((entry) => !before.includes(entry)))
        (listener as (signal: string) => void)("SIGTERM");
      expect(await done).toBe(0);
      expect(Date.now() - stoppedAt).toBeLessThan(WEB_STOP_TURN_MS + 4_000);
      expect((await pending).status).toBe(503);
      expect(err).toContain(
        "  ✗ requests left without a full answer: 1 cut off\n\nomega web — stopped.\n",
      );
      const sent = requests;
      await new Promise((resolve) => setTimeout(resolve, 2_500)); // two retry waits
      expect(requests).toBe(sent);
    } finally {
      stdout.write = saved.out;
      stderr.write = saved.err;
      if (saved.tty === undefined) Reflect.deleteProperty(stdout, "isTTY");
      else Object.defineProperty(stdout, "isTTY", saved.tty);
      if (saved.base === undefined) delete env.OMEGA_MODEL_BASE_URL;
      else env.OMEGA_MODEL_BASE_URL = saved.base;
      if (saved.model === undefined) delete env.OMEGA_MODEL;
      else env.OMEGA_MODEL = saved.model;
    }
  }, 40_000);

  it("drops the connection of a client that never finishes its request", async () => {
    const handle = await createWebChatServer({ backend: "echo" });
    const { connect } = await import("node:net");
    const socket = connect(handle.port, "127.0.0.1");
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.on("error", () => undefined);
    socket.write(
      `POST /api/chat HTTP/1.1\r\nHost: 127.0.0.1:${String(handle.port)}\r\nCookie: ${handle.cookie}\r\nContent-Length: 100\r\n\r\n{`,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    const startedAt = Date.now();
    await handle.close();
    await closed;
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });
});
