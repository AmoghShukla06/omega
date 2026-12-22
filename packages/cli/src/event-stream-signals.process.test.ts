import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const cli = resolve(import.meta.dirname, "../dist/index.js");
// The core module the CLI loads, by its real path: a preload that imports it shares the CLI's instance.
const core = pathToFileURL(realpathSync(resolve(import.meta.dirname, "../node_modules/@omega/core/dist/index.js"))).href;

// Forward the real bytes, but withhold notification of write completion from the CLI.
// beforeExit is the barrier: after the first response is ended and stdin is exhausted,
// queued work (including a second request, on regression) can settle without a sleep.
const holdTerminalCallback = `
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function(chunk, ...args) {
  const line = String(chunk);
  if (line.includes('"run.finished"') && line.includes('"interrupted"') && typeof args.at(-1) === 'function') {
    const complete = args.pop();
    args.push((...result) => {
      process.once('message', command => {
        if (command !== 'settle') throw new Error('unexpected IPC command');
        process.once('beforeExit', () => process.send('released', () => complete(...result)));
        process.channel.unref();
      });
      process.send('held');
    });
  }
  return write(chunk, ...args);
};
`;

// Forward the real bytes and withhold the interrupted record's write callback for good, with a
// timer keeping the event loop alive: only a shutdown deadline or a forced exit ends the process.
// With a repeat signal named, the preload raises it once the parent has been told of the hold.
function holdTerminalForever(repeat?: "SIGINT" | "SIGTERM"): string {
  return `
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function(chunk, ...args) {
  const line = String(chunk);
  if (line.includes('"run.finished"') && line.includes('"interrupted"') && typeof args.at(-1) === 'function') {
    args.pop();
    args.push(() => {
      setInterval(() => {}, 60_000);
      process.send('held', () => { ${repeat === undefined ? "" : `process.kill(process.pid, ${JSON.stringify(repeat)});`} });
    });
  }
  return write(chunk, ...args);
};
`;
}

// A dispose that does not settle: every call to the session sandbox's dispose tells the parent over
// IPC and holds a timer standing in for the live handle it waits on. Only a deadline or a forced exit
// ends the process.
const hangDispose = `
import(${JSON.stringify(core)}).then(({ LocalSandbox }) => {
  LocalSandbox.prototype.dispose = function() {
    setInterval(() => {}, 60_000);
    process.send('disposing');
    return new Promise(() => {});
  };
});
`;

// Hold the completed turn's session checkpoint: once the parent arms it, the next session update
// tells the parent and waits for SIGTERM. This listener runs before the CLI's own, and the held update
// resumes after both, so the signal lands after the model reply and before the turn's record.
const sessionStore = pathToFileURL(resolve(import.meta.dirname, "../dist/chat/session-store-v2.js")).href;
const holdCheckpoint = `
let armed = false;
let release;
process.on('message', command => {
  if (command === 'arm') { armed = true; process.send('armed'); }
});
process.on('SIGTERM', () => { release?.(); });
import(${JSON.stringify(sessionStore)}).then(({ ChatSessionStoreV2 }) => {
  const updateFrom = ChatSessionStoreV2.prototype.updateFrom;
  ChatSessionStoreV2.prototype.updateFrom = function(...args) {
    if (!armed) return updateFrom.apply(this, args);
    armed = false;
    return new Promise(resolve => {
      release = () => resolve(updateFrom.apply(this, args));
      process.send('checkpoint');
    });
  };
});
`;

// An asynchronous stdout for the completed turn's legacy record: its bytes are written, and its write
// callback runs, 750 ms after chat writes it. A process that exits without waiting for that loses the record.
const slowNormalRecord = `
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function(chunk, ...args) {
  const line = String(chunk);
  if (line.includes('"turn":1') && line.includes('"input":"hello"') && !line.includes('"interrupted"')) {
    const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined;
    process.send('record held');
    setTimeout(() => { write(chunk, ...args, (...result) => callback?.(...result)); }, 750);
    return true;
  }
  return write(chunk, ...args);
};
`;

// Raise SIGTERM as soon as chat installs its own SIGTERM listener, so the signal lands after the takeover
// and before the turn's first record, while startup work is still pending.
const sigtermAtTakeover = `
const on = process.on.bind(process);
process.on = function(event, listener) {
  const result = on(event, listener);
  if (event === 'SIGTERM' && listener.name === 'onSigterm') { process.on = on; process.kill(process.pid, 'SIGTERM'); }
  return result;
};
`;

const reportDispose = `
import(${JSON.stringify(core)}).then(({ LocalSandbox }) => {
  const dispose = LocalSandbox.prototype.dispose;
  LocalSandbox.prototype.dispose = function(...args) {
    process.send('disposing');
    return dispose.apply(this, args);
  };
});
`;

const ignoreRunAbort = `
import(${JSON.stringify(core)}).then(({ OmegaRuntime }) => {
  const run = OmegaRuntime.prototype.run;
  OmegaRuntime.prototype.run = async function(agent, input, options) {
    options?.signal?.addEventListener('abort', () => process.send('run abort seen'), { once: true });
    const output = await run.call(this, agent, input, { ...options, signal: undefined });
    process.send('run returned');
    return output;
  };
});
`;

// Break stdout once SIGTERM arrives. This listener runs before the CLI's own, so the CLI's
// signal-time flush of the held model text meets a throwing write.
const throwAfterSigterm = `
let armed = false;
process.on('SIGTERM', () => { armed = true; });
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function(chunk, ...args) {
  if (armed) throw new Error('stdout write refused by the test preload');
  return write(chunk, ...args);
};
`;

interface ChatOptions {
  readonly events?: boolean;
  readonly preload?: string;
  readonly input?: string;
  readonly prompt?: string;
  // The first streamed piece. A piece without trailing whitespace leaves a word held for the flush.
  readonly firstPiece?: string;
  // Start the body without waiting for the model request (a signal before the turn); firstResponse is then unset.
  readonly beforeModel?: boolean;
}

interface Chat {
  readonly child: ChildProcess;
  readonly firstResponse: ServerResponse;
  readonly messages: unknown[];
  readonly closed: Promise<[number | null, NodeJS.Signals | null]>;
  stdout(): string;
  stderr(): string;
  requests(): number;
  beforeClose<T>(pending: Promise<T>, stage: string): Promise<T>;
  // Wait for the child to close, at most `ms`; past that, kill it and report what was observed.
  exitWithin(ms: number): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }>;
}

const done = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

async function withChat(options: ChatOptions, body: (chat: Chat) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omega-chat-event-signal-"));
  let modelRequested!: (response: ServerResponse) => void;
  const midTurn = new Promise<ServerResponse>(resolve => { modelRequested = resolve; });
  let requests = 0;
  const piece = JSON.stringify(options.firstPiece ?? "working ");
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: {"choices":[{"index":0,"delta":{"content":${piece}}}]}\n\n`);
    // Only the parent can complete the first turn. Don't hang on an unexpected second.
    if (++requests === 1) modelRequested(res);
    else res.end(done);
  });
  try {
    const preload = join(dir, "preload.cjs");
    if (options.preload !== undefined) await writeFile(preload, options.preload);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const args = [cli, "chat", "--backend", "gateway", "--no-tui", "--no-learning", "--json"];
    if (options.events !== false) args.push("--events");
    if (options.prompt !== undefined) args.push(options.prompt);
    if (options.preload !== undefined) args.unshift("--require", preload);
    const child = spawn(process.execPath, args, {
      cwd: dir, stdio: options.preload !== undefined ? ["pipe", "pipe", "pipe", "ipc"] : "pipe", timeout: 45_000, killSignal: "SIGKILL",
      env: {
        PATH: process.env.PATH, HOME: dir, OMEGA_HOME: join(dir, "home"), OMEGA_BRAIN_DIR: join(dir, "brain"),
        OMEGA_MODEL: "scripted-model", OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
        OMEGA_NO_UPDATE_CHECK: "1", OMEGA_TELEMETRY: "0", NO_COLOR: "1"
      }
    });
    const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>; // close, not exit: both output pipes have drained
    let stdout = "", stderr = "";
    const messages: unknown[] = [];
    child.on("message", message => { messages.push(message); });
    child.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    function beforeClose<T>(pending: Promise<T>, stage: string): Promise<T> {
      return Promise.race([pending, closed.then(([code, sig]) => {
        throw new Error(`chat exited before ${stage} (${code ?? sig}): ${stderr}`);
      })]);
    }
    async function exitWithin(ms: number) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<"deadline">(resolve => { timer = setTimeout(() => resolve("deadline"), ms); });
      const first = await Promise.race([closed, deadline]);
      clearTimeout(timer);
      if (first !== "deadline") return { code: first[0], signal: first[1], timedOut: false };
      child.kill("SIGKILL");
      const [code, signal] = await closed;
      return { code, signal, timedOut: true };
    }
    try {
      child.stdin!.end(options.prompt === undefined ? options.input ?? "hello\n" : undefined);
      const firstResponse = options.beforeModel === true ? undefined as unknown as ServerResponse : await beforeClose(midTurn, "model request");
      await body({
        child, firstResponse, messages, closed, beforeClose, exitWithin,
        stdout: () => stdout, stderr: () => stderr, requests: () => requests
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function eventRecords(stdout: string, stderr: string): Array<Record<string, unknown>> {
  expect(stdout.endsWith("\n"), stderr).toBe(true);
  return stdout.slice(0, -1).split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
}

function expectOneInterruptedResult(chat: Chat): void {
  const records = eventRecords(chat.stdout(), chat.stderr());
  for (const record of records) expect(record.protocol, JSON.stringify(record)).toBe("omega-events/v1");
  expect(records[0]).toMatchObject({ type: "run.started" });
  expect(records.at(-1)).toMatchObject({ protocol: "omega-events/v1", type: "run.finished", status: "interrupted" });
  expect(records.filter(row => row.type === "run.finished")).toHaveLength(1);
}

// The CLI's shutdown deadline is 2 s; this bound leaves room for a loaded host.
const exitBound = 10_000;

describe.skipIf(process.platform === "win32")("piped omega chat --json --events", () => {
  it.each(["SIGINT", "SIGTERM"] as const)("ends with one interrupted result after %s mid-turn", async signal => {
    await withChat({}, async chat => {
      expect(chat.child.kill(signal)).toBe(true);
      const [code, exitSignal] = await chat.closed;
      expectOneInterruptedResult(chat);
      expect(chat.requests()).toBe(1);
      expect(exitSignal, chat.stderr()).toBeNull();
      expect(code, chat.stderr()).toBe(signal === "SIGINT" ? 130 : 143);
    });
  }, 60_000);

  it("does not start a queued turn while the interrupted terminal write callback is held", async () => {
    await withChat({ preload: holdTerminalCallback, input: "first\nsecond\n" }, async chat => {
      const held = once(chat.child, "message");
      expect(chat.child.kill("SIGTERM")).toBe(true);
      expect((await chat.beforeClose(held, "terminal callback"))[0]).toBe("held");
      const released = once(chat.child, "message");
      chat.firstResponse.end(done);
      chat.child.send("settle");
      expect((await chat.beforeClose(released, "callback release"))[0]).toBe("released");
      const [code, exitSignal] = await chat.closed;
      expectOneInterruptedResult(chat);
      expect(chat.requests()).toBe(1);
      expect(exitSignal, chat.stderr()).toBeNull();
      expect(code, chat.stderr()).toBe(143);
    });
  }, 60_000);

  it("exits 143 by the shutdown deadline when the interrupted record's write callback does not arrive", async () => {
    await withChat({ preload: holdTerminalForever() }, async chat => {
      const held = once(chat.child, "message");
      expect(chat.child.kill("SIGTERM")).toBe(true);
      expect((await chat.beforeClose(held, "terminal callback"))[0]).toBe("held");
      const exit = await chat.exitWithin(exitBound);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
      expectOneInterruptedResult(chat);
    });
  }, 60_000);

  it.each([
    ["SIGTERM", "SIGINT", 130],
    ["SIGINT", "SIGTERM", 143]
  ] as const)("exits at once with the second signal's code after %s then %s during shutdown", async (first, second, expected) => {
    await withChat({ preload: holdTerminalForever(second) }, async chat => {
      expect(chat.child.kill(first)).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expect(chat.messages).toContain("held");
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: expected, signal: null });
      expectOneInterruptedResult(chat);
    });
  }, 60_000);

  it("reports one interruption when the chat runtime returns normally after SIGTERM", async () => {
    await withChat({ preload: hangDispose + ignoreRunAbort }, async chat => {
      // The model stream ends only once the turn's abort has reached the run, so the run returns after it.
      const seen = (message: string) => new Promise<void>(resolve => {
        if (chat.messages.includes(message)) resolve();
        else chat.child.on("message", function onMessage(received) { if (received === message) { chat.child.off("message", onMessage); resolve(); } });
      });
      const disposing = seen("disposing"), aborted = seen("run abort seen");
      expect(chat.child.kill("SIGTERM")).toBe(true);
      await chat.beforeClose(Promise.all([disposing, aborted]), "dispose and the run's abort");
      chat.firstResponse.end(done);
      const exit = await chat.exitWithin(exitBound);
      expect(chat.messages).toContain("run returned");
      expectOneInterruptedResult(chat);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
    });
  }, 60_000);

  it("exits 143 when stdout throws during the signal-time flush", async () => {
    await withChat({ preload: throwAfterSigterm, firstPiece: "working on it" }, async chat => {
      expect(chat.child.kill("SIGTERM")).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
      // This catches an escaped throw, which Node prints to stderr before exiting with code 1.
      expect(chat.stderr()).not.toContain("stdout write refused by the test preload");
    });
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("one-shot omega chat --json", () => {
  it("reports one interrupted result and disposes after SIGTERM with --events", async () => {
    await withChat({ prompt: "hello", preload: reportDispose }, async chat => {
      expect(chat.child.kill("SIGTERM")).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expectOneInterruptedResult(chat);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
      expect(chat.messages).toContain("disposing");
    });
  }, 60_000);

  it("reports one interrupted result and disposes after SIGINT with --events", async () => {
    await withChat({ prompt: "hello", preload: reportDispose }, async chat => {
      expect(chat.child.kill("SIGINT")).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expectOneInterruptedResult(chat);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 130, signal: null });
      expect(chat.messages).toContain("disposing");
    });
  }, 60_000);

  it("writes one interrupted result and exits 143 when SIGTERM lands after the takeover and before the turn starts", async () => {
    await withChat({ prompt: "hello", preload: sigtermAtTakeover, beforeModel: true }, async chat => {
      const exit = await chat.exitWithin(exitBound);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
      expect(chat.requests()).toBe(0);
      expectOneInterruptedResult(chat);
    });
  }, 60_000);

  it("disposes and exits 143 after SIGTERM without --events", async () => {
    await withChat({ prompt: "hello", events: false, preload: reportDispose }, async chat => {
      expect(chat.child.kill("SIGTERM")).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
      expect(chat.messages).toContain("disposing");
    });
  }, 60_000);

  it("exits 130 when SIGINT follows SIGTERM during a held one-shot shutdown", async () => {
    await withChat({ prompt: "hello", preload: holdTerminalForever("SIGINT") }, async chat => {
      expect(chat.child.kill("SIGTERM")).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 130, signal: null });
      expect(chat.messages).toContain("held");
      expectOneInterruptedResult(chat);
    });
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("piped omega chat --json without --events", () => {
  it("writes the normal record and exits 143 when SIGTERM lands after the model reply and before the record", async () => {
    await withChat({ events: false, preload: holdCheckpoint, prompt: "hello" }, async chat => {
      const armed = once(chat.child, "message");
      chat.child.send("arm");
      expect((await chat.beforeClose(armed, "arm"))[0]).toBe("armed");
      const checkpoint = once(chat.child, "message");
      chat.firstResponse.end(done);
      expect((await chat.beforeClose(checkpoint, "checkpoint"))[0]).toBe("checkpoint");
      expect(chat.child.kill("SIGTERM")).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
      const records = eventRecords(chat.stdout(), chat.stderr());
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ turn: 1, input: "hello" });
      expect(records[0]).not.toHaveProperty("interrupted");
    });
  }, 60_000);

  it("waits for the normal record's write before it exits 143 when SIGTERM lands after the model reply", async () => {
    await withChat({ events: false, preload: holdCheckpoint + slowNormalRecord, prompt: "hello" }, async chat => {
      const armed = once(chat.child, "message");
      chat.child.send("arm");
      expect((await chat.beforeClose(armed, "arm"))[0]).toBe("armed");
      const checkpoint = once(chat.child, "message");
      chat.firstResponse.end(done);
      expect((await chat.beforeClose(checkpoint, "checkpoint"))[0]).toBe("checkpoint");
      expect(chat.child.kill("SIGTERM")).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expect(chat.messages).toContain("record held");
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
      const records = eventRecords(chat.stdout(), chat.stderr());
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ turn: 1, input: "hello" });
      expect(records[0]).not.toHaveProperty("interrupted");
    });
  }, 60_000);

  it("does not start a queued turn while the shutdown's dispose is pending", async () => {
    await withChat({ events: false, preload: hangDispose, input: "first\nsecond\n" }, async chat => {
      const disposing = once(chat.child, "message");
      expect(chat.child.kill("SIGTERM")).toBe(true);
      expect((await chat.beforeClose(disposing, "dispose"))[0]).toBe("disposing");
      chat.firstResponse.end(done);
      const exit = await chat.exitWithin(exitBound);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: 143, signal: null });
      expect(chat.requests(), chat.stderr()).toBe(1);
      const records = eventRecords(chat.stdout(), chat.stderr());
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ turn: 1, input: "first", interrupted: true });
    });
  }, 60_000);

  // Last wins, as with --events: the deadline would exit with the first signal's code.
  it.each([
    ["SIGTERM", "SIGINT", 130],
    ["SIGINT", "SIGTERM", 143]
  ] as const)("exits at once with the second signal's code after %s then %s while the dispose hangs", async (first, second, expected) => {
    await withChat({ events: false, preload: hangDispose }, async chat => {
      const disposing = once(chat.child, "message");
      expect(chat.child.kill(first)).toBe(true);
      expect((await chat.beforeClose(disposing, "dispose"))[0]).toBe("disposing");
      expect(chat.child.kill(second)).toBe(true);
      const exit = await chat.exitWithin(exitBound);
      expect({ code: exit.code, signal: exit.signal }, chat.stderr()).toEqual({ code: expected, signal: null });
    });
  }, 60_000);
});
