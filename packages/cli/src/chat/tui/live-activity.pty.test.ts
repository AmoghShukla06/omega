import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The live activity line and the background tray in a real terminal: the real `omega chat` from this
 * source tree (tsx), in a pseudo-terminal (scripts/tui-e2e/pty_bridge.py), read through a headless
 * terminal of the same size, on a brand-new machine (fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR).
 *
 * The only server is an Ollama stand-in this file starts on 127.0.0.1. What it does depends on a word
 * in the newest user message, so each turn exercises one state end to end:
 *   SLOW-ANSWER   the first byte waits 2.5 s, then the answer streams in chunks;
 *   QUIET-ANSWER  the first byte waits 5 s, past the quiet note (it comes at 3 s here);
 *   CALM-ANSWER   the first byte waits 10 s (the reduced-motion run reads the screen before it);
 *   STALL-ANSWER  one chunk, then nothing for 8 s, then the rest (the stall warning is set to 6 s);
 *   HELD-ANSWER   ten chunks a second apart for a question the chat checks before it shows the answer;
 *   REASON-ANSWER Chat Completions reasoning every 0.5 s for 9 s (kept, not shown), then the answer;
 *   FAIL-ANSWER   every request gets HTTP 429, so the turn fails and says why;
 * and one turn is sent while the stand-in is not listening at all (every connection is refused).
 *   BGTASK        a background lane's request, answered after 5 s.
 * HTTP and HTTPS go through a proxy address nothing listens on, so nothing leaves the machine.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(here, "../../..");
const ENTRY = path.join(CLI_ROOT, "src", "index.ts");
const BRIDGE = path.join(CLI_ROOT, "scripts", "tui-e2e", "pty_bridge.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");

const ENTER = "\r";
const ESC = "\u001b";
const LOCAL_MODEL = "stub-model:latest";
const STALL_NOTICE_MS = 6_000;

// The TUI draws each repaint between these two marks (synchronized output), so a terminal shows it all at once.
const REPAINT = /\u001b\[\?2026h[^]*?\u001b\[\?2026l/gu;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const seen: string[] = [];
let server: Server;
let ollamaHost = "";
let root = "";
let sharedTmp = "";

/** The newest user message's text, however the request shapes it. */
function lastUserText(body: {
  readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
}): string {
  const user = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
  if (user === undefined) return "";
  if (typeof user.content === "string") return user.content;
  return JSON.stringify(user.content ?? "");
}

function chunk(model: string, content: string, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: "chatcmpl-live", model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish }] })}\n\n`;
}

async function streamAnswer(
  response: ServerResponse,
  model: string,
  parts: readonly string[],
  gapMs: number,
): Promise<void> {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const part of parts) {
    response.write(chunk(model, part));
    await sleep(gapMs);
  }
  response.end(`${chunk(model, "", "stop")}data: [DONE]\n\n`);
}

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  raw: string,
): Promise<void> {
  const body = JSON.parse(raw) as {
    readonly stream?: boolean;
    readonly model?: string;
    readonly messages?: readonly { role?: string; content?: unknown }[];
  };
  const model = body.model ?? LOCAL_MODEL;
  const text = lastUserText(body);
  const scenario =
    [
      "SLOW-ANSWER",
      "QUIET-ANSWER",
      "CALM-ANSWER",
      "STALL-ANSWER",
      "HELD-ANSWER",
      "REASON-ANSWER",
      "FAIL-ANSWER",
      "BGTASK",
    ].find((word) => text.includes(word)) ?? "plain";
  seen.push(`${request.method} ${request.url} ${scenario}`);
  if (scenario === "FAIL-ANSWER") {
    response.writeHead(429, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "rate limited by the stand-in" } }));
    return;
  }
  if (body.stream !== true) {
    if (scenario === "BGTASK") await sleep(5_000);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: "chatcmpl-live",
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Notes collected." },
            finish_reason: "stop",
          },
        ],
      }),
    );
    return;
  }
  if (scenario === "SLOW-ANSWER" || scenario === "QUIET-ANSWER" || scenario === "CALM-ANSWER") {
    await sleep(scenario === "SLOW-ANSWER" ? 2_500 : scenario === "QUIET-ANSWER" ? 5_000 : 10_000);
    await streamAnswer(
      response,
      model,
      ["The slow ", "answer arrives ", "in pieces.\n", "Line two.\n", "Done.\n"],
      300,
    );
    return;
  }
  if (scenario === "HELD-ANSWER") {
    await streamAnswer(
      response,
      model,
      Array.from({ length: 10 }, (_, i) => `held piece ${i + 1}. `),
      1_000,
    );
    return;
  }
  if (scenario === "REASON-ANSWER") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (let i = 0; i < 18; i += 1) {
      response.write(
        `data: ${JSON.stringify({ id: "chatcmpl-live", model, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: `step ${i + 1} of the reasoning. ` }, finish_reason: null }] })}\n\n`,
      );
      await sleep(500);
    }
    response.end(
      `${chunk(model, "Reasoned answer.\n")}${chunk(model, "", "stop")}data: [DONE]\n\n`,
    );
    return;
  }
  if (scenario === "STALL-ANSWER") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(chunk(model, "Starting the answer.\n"));
    await sleep(STALL_NOTICE_MS + 2_000);
    response.end(
      `${chunk(model, "Recovered after the pause.\n")}${chunk(model, "", "stop")}data: [DONE]\n\n`,
    );
    return;
  }
  if (scenario === "BGTASK") await sleep(5_000);
  const reply = scenario === "BGTASK" ? "Notes collected.\n" : "ok\n";
  await streamAnswer(response, model, [reply], 10);
}

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "omega-live-activity-pty-"));
  sharedTmp = path.join(root, "tmp");
  mkdirSync(sharedTmp, { recursive: true });
  server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ name: LOCAL_MODEL, model: LOCAL_MODEL }] }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      let raw = "";
      request.on("data", (part: Buffer) => {
        raw += part.toString("utf8");
      });
      request.on("end", () => {
        void answer(request, response, raw);
      });
      return;
    }
    seen.push(`${request.method} ${request.url} other`);
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  ollamaHost = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

/** The stand-in stops accepting connections (each new one is refused) until {@link startListening}. */
async function stopListening(): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startListening(): Promise<void> {
  const port = Number(ollamaHost.split(":")[1]);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
}

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

function freshMachine(extra: Record<string, string> = {}): {
  readonly env: Record<string, string>;
  readonly work: string;
} {
  const base = mkdtempSync(path.join(root, "machine-"));
  const dirs = {
    home: path.join(base, "home"),
    work: path.join(base, "work"),
    brain: path.join(base, "brain"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return {
    work: dirs.work,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: dirs.home,
      OMEGA_HOME: path.join(dirs.home, ".omega"),
      OMEGA_BRAIN_DIR: dirs.brain,
      TMPDIR: `${sharedTmp}/`,
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OLLAMA_HOST: ollamaHost,
      OMEGA_TUI_STALL_NOTICE_MS: String(STALL_NOTICE_MS),
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1",
      ...extra,
    },
  };
}

/** `omega chat` on the stand-in model in a real terminal; keys in, the screen and the raw bytes out. */
class ChatSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly terminal: Terminal;
  private pending = Promise.resolve();
  /** Every byte the program wrote. */
  raw = "";

  constructor(
    machine: ReturnType<typeof freshMachine>,
    readonly cols: number,
    readonly rows: number,
  ) {
    this.terminal = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    const argv = [
      process.execPath,
      "--no-warnings",
      "--import",
      pathToFileURL(TSX_LOADER).href,
      ENTRY,
      "chat",
      "--backend",
      "ollama",
      "--model",
      LOCAL_MODEL,
      "--no-onboarding",
      "--trust-directory",
      "reduced",
      "--lean",
    ];
    this.child = spawn("python3", ["-I", BRIDGE, String(cols), String(rows), "--", ...argv], {
      cwd: machine.work,
      env: machine.env,
    });
    this.child.stdout.on("data", (part: Buffer) => {
      this.raw += part.toString("utf8");
      this.pending = this.pending.then(
        () => new Promise<void>((resolve) => this.terminal.write(new Uint8Array(part), resolve)),
      );
    });
    this.child.stderr.resume();
  }

  /** Whole repaints so far. Reads of the pipe are no measure: a busy machine splits one repaint over several. */
  get repaints(): number {
    return this.raw.match(REPAINT)?.length ?? 0;
  }

  async viewport(): Promise<string> {
    await this.pending;
    const buffer = this.terminal.buffer.active;
    return Array.from(
      { length: this.rows },
      (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "",
    ).join("\n");
  }

  async until(needle: RegExp | string, what: string, timeoutMs = 30_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const screen = await this.viewport();
      if (typeof needle === "string" ? screen.includes(needle) : needle.test(screen)) return screen;
      if (Date.now() > deadline)
        throw new Error(
          `timed out after ${timeoutMs} ms waiting for ${what}; the screen:\n${screen}`,
        );
      await sleep(50);
    }
  }

  async send(keys: string, settleMs = 300): Promise<void> {
    this.child.stdin.write(keys);
    await sleep(settleMs);
  }

  async submit(text: string): Promise<void> {
    for (const ch of text) this.child.stdin.write(ch);
    await sleep(500);
    // A slash line opens the command menu: Esc closes it (the line stays), then Enter runs the line.
    if (text.startsWith("/")) await this.send(ESC, 700);
    await this.send(ENTER);
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await Promise.race([new Promise((resolve) => this.child.on("exit", resolve)), sleep(20_000)]);
    this.terminal.dispose();
  }
}

async function chatAtComposer(
  extra: Record<string, string> = {},
  cols = 80,
  rows = 24,
): Promise<ChatSession> {
  const session = new ChatSession(freshMachine(extra), cols, rows);
  await session.until("type a task", "the composer", 240_000);
  await sleep(1_500);
  return session;
}

/** The one screen row the activity line is on, or undefined. */
function activityRow(screen: string, pattern: RegExp): string | undefined {
  return screen.split("\n").find((row) => pattern.test(row));
}

describe.skipIf(process.platform === "win32")("live activity in a real terminal", () => {
  it("slow, quiet, stalled, held, unreachable and rate-limited turns each say what is happening", async () => {
    const session = await chatAtComposer();
    try {
      // Slow first byte: the line is up at once and its clock moves; nothing reads as hung.
      await session.submit("SLOW-ANSWER please");
      const waiting = await session.until(
        /thinking(?: · [^\n]*?)?\s+\d+s · esc to interrupt/,
        "the activity line before the first byte",
        10_000,
      );
      expect(activityRow(waiting, /esc to interrupt/)!.length).toBeLessThanOrEqual(80);
      await session.until(
        /thinking(?: · [^\n]*?)?\s+[12]s · esc to interrupt/,
        "the elapsed clock counting",
        6_000,
      );
      await session.until("The slow answer arrives", "the streamed answer", 30_000);
      await session.until(/✓ done in \d+s/, "the settled summary in the status line", 30_000);

      // No first byte for a while: the line stops saying "thinking" and says what it is waiting on.
      await session.submit("QUIET-ANSWER please");
      const quietStart = await session.until(
        /waiting for provider — no data for [345]s\s+\d+s · esc to interrupt/,
        "the wait for the provider named",
        15_000,
      );
      expect(activityRow(quietStart, /waiting for provider/)!.length).toBeLessThanOrEqual(80);
      await session.until(/✓ done in \d+s/, "the settled summary after the quiet start", 30_000);

      // A stream that goes quiet: a calm note, then the warning and the way out, then recovery.
      await session.submit("STALL-ANSWER please");
      await session.until(/no data for [345]s/, "the quiet note", 15_000);
      const stalled = await session.until(
        /! .*no data for [6-9]s.*esc to stop · ↑ to resend/,
        "the stall warning",
        15_000,
      );
      expect(stalled).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] .*no data for/u); // no spinner over a stalled stream
      await session.until("Recovered after the pause.", "the stream recovering", 20_000);
      await session.until(/✓ done in \d+s/, "the settled summary after the stall", 30_000);

      // A percentage-per-serving question makes the chat check the answer before it shows it, so the
      // streamed text is held back. The model streams the whole time: the line must never name silence.
      await session.submit("HELD-ANSWER what percentage of fat is there per serving?");
      await session.until(/\d+s · esc to interrupt/, "the line for the held answer", 10_000);
      const heldUntil = Date.now() + 8_000;
      while (Date.now() < heldUntil) {
        const screen = await session.viewport();
        expect(screen).not.toContain("no data for");
        expect(screen).not.toContain("held piece"); // held back: this is the path under test
        await sleep(250);
      }
      await session.send(ESC, 1_000);
      await session.until(
        /■ interrupted after \d+s|✓ done in \d+s|✗ failed after \d+s/,
        "the held turn settling",
        60_000,
      );

      // A model that reasons over Chat Completions: the reasoning is kept, not shown, but its chunks arrive the
      // whole time, so the line must never name silence over them.
      await session.submit("REASON-ANSWER please");
      await session.until(/\d+s · esc to interrupt/, "the line for the reasoning turn", 10_000);
      const reasoningUntil = Date.now() + 7_000;
      while (Date.now() < reasoningUntil) {
        expect(await session.viewport()).not.toContain("no data for");
        await sleep(250);
      }
      await session.until("Reasoned answer.", "the answer after the reasoning", 30_000);
      await session.until(/✓ done in \d+s/, "the settled summary after the reasoning", 30_000);

      // The provider refuses every connection: the line keeps counting while the client tries, then the
      // turn fails and the status line says why.
      await stopListening();
      try {
        await session.submit("OFFLINE-ANSWER please");
        await session.until(
          /(?:thinking|waiting for provider|retrying|reconnecting)\b[^\n]*?\s+[1-9]s · esc to/,
          "the line counting while the provider is unreachable",
          15_000,
        );
        // The status line is cut at the terminal's width, so only the start of the reason is matched.
        await session.until(
          /✗ failed after \d+s — couldn't reach/,
          "the unreachable-provider failure and its reason",
          120_000,
        );
      } finally {
        await startListening();
      }

      // A provider that rate-limits every request: the turn fails and the status line says why.
      await session.submit("FAIL-ANSWER please");
      await session.until(
        /✗ failed after \d+s — the AI provider is rate/,
        "the rate-limit failure and its reason",
        120_000,
      );
      expect(seen.filter((line) => line.includes("FAIL-ANSWER")).length).toBeGreaterThanOrEqual(1);
    } finally {
      await session.close();
    }
  }, 600_000);

  it("a background lane shows in the tray with its clock and how to stop it, then ✓; then nothing repaints", async () => {
    const session = await chatAtComposer();
    try {
      await session.submit("/background BGTASK collect the release notes");
      await session.until(/◦ task\s+.*BGTASK.*· \d+s/, "the background row", 60_000);
      expect(await session.viewport()).toContain("/ps to see or stop (k)");
      await session.until(/✓ task\s+.*BGTASK.*done after \d+s/, "the background finish", 120_000);
      // Idle: once the ✓ has lingered and gone, nothing repaints.
      await sleep(9_000);
      expect(await session.viewport()).not.toMatch(/✓ task\s+.*BGTASK/);
      const before = session.raw.length;
      await sleep(2_500);
      expect(session.raw.length - before).toBe(0);
    } finally {
      await session.close();
    }
  }, 600_000);

  it("NO_COLOR and OMEGA_REDUCED_MOTION: a still dot, plain glyphs, no colour, and a calm repaint rate", async () => {
    const session = await chatAtComposer(
      { NO_COLOR: "1", OMEGA_REDUCED_MOTION: "1", OMEGA_TUI_STALL_NOTICE_MS: "60000" },
      60,
      20,
    );
    try {
      await session.submit("CALM-ANSWER please");
      const screen = await session.until(
        /● thinking(?: · [^\n]*?)?\s+\d+s · esc to interrupt/,
        "the still activity line",
        60_000,
      );
      expect(screen).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
      // The turn's start may repaint a few more times. Count from the first 0.7 s without a repaint.
      let repaints = 0;
      for (const end = Date.now() + 5_000; repaints !== session.repaints; await sleep(700)) {
        expect(Date.now(), "the screen kept repainting").toBeLessThan(end);
        repaints = session.repaints;
      }
      expect(repaints).toBeGreaterThan(0); // the marks are there to count
      // Still before the first byte, and the calm clock ticks every 5 s: one repaint at most.
      await sleep(2_500);
      expect(session.repaints - repaints).toBeLessThanOrEqual(1);
      await session.until(/✓ done in \d+s/, "the settled summary", 30_000);
      expect(session.raw).not.toMatch(/\u001b\[(?:3[0-7]|38;[25];[\d;]+|9[0-7])m/u);
    } finally {
      await session.close();
    }
  }, 600_000);
});
