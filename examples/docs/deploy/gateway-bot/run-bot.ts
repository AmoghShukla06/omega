// Test plumbing, not shown on the page: run `omega gateway` (the built CLI in this checkout) as a child
// process against a fake Telegram Bot API, the preload that cookbook 64 uses, so no token and no network
// are needed. The model is a scripted OpenAI-compatible endpoint on 127.0.0.1, reached through
// `--backend gateway`. The run ends with SIGTERM once every update has been handled.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const OMEGA_BIN = join(import.meta.dirname, "../../../../packages/cli/dist/index.js");
/** Replaces `fetch` inside the bot process: it serves `FAKE_TELEGRAM_UPDATES` and logs every Bot API call. */
export const FAKE_TELEGRAM = join(import.meta.dirname, "../../../cookbook/64-telegram-dm-bot/fake-telegram-bot-api.mjs");

export interface Update {
  readonly from: number;
  readonly text: string;
  /** The chat the message is from; without it the message is a DM from `from`. */
  readonly chat?: { readonly id: number; readonly type: "group" | "supergroup" | "channel" };
}

export interface BotRun {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
  /** The text of each sendMessage the bot made, with the chat it went to. */
  readonly sent: readonly { chat: number; text: string }[];
}

interface LogEntry {
  readonly method?: string;
  readonly body?: { chat_id?: number; text?: string };
}

function readLog(file: string): LogEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry);
}

let runs = 0;

/**
 * Start `omega gateway <args>` in `cwd`, deliver `updates`, wait until each is replied to or ignored,
 * then stop it with `signal`. `logFile` must be new for each run.
 */
export function runBot(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly home: string;
  readonly logFile: string;
  readonly updates?: readonly Update[];
  readonly env?: Record<string, string>;
  readonly signal?: NodeJS.Signals;
  /**
   * The `fetch` replacement loaded with `--import`; the fake Bot API by default. It reads the same
   * FAKE_TELEGRAM_* variables (log file, updates, pass-through prefix) and writes the same log lines.
   */
  readonly preload?: string;
  /** Start this script, which runs `omega gateway` itself, in place of the built CLI with `args`. */
  readonly script?: string;
}): Promise<BotRun> {
  const { args, cwd, home, logFile, updates = [], env = {}, signal = "SIGTERM", preload = FAKE_TELEGRAM, script } = options;
  const command = script === undefined ? [process.execPath, "--import", preload, OMEGA_BIN, "gateway", ...args] : [script];
  const child = spawn(command[0]!, command.slice(1), {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      OMEGA_NO_UPDATE_CHECK: "1",
      NODE_NO_WARNINGS: "1",
      TELEGRAM_BOT_TOKEN: "123456:FAKE-TOKEN",
      ...(script === undefined ? {} : { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }),
      FAKE_TELEGRAM_LOG: logFile,
      FAKE_TELEGRAM_UPDATES: JSON.stringify(updates),
      FAKE_TELEGRAM_FIRST_MESSAGE_ID: String((runs += 1) * 100), // as in Telegram, no id repeats after a restart
      ...env
    }
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on("close", (code, exitSignal) => resolve({ code, signal: exitSignal }))
  );
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const handled = (output.match(/↳ replied to|ignored a message|turn error/g) ?? []).length;
      const sends = readLog(logFile).filter((entry) => entry.method === "sendMessage").length;
      const done = output.includes("live on") && handled >= updates.length && sends >= (output.match(/↳ replied to|turn error/g) ?? []).length;
      if (done || child.exitCode !== null || Date.now() - started > 60_000) {
        clearInterval(timer);
        if (child.exitCode === null) child.kill(done ? signal : "SIGKILL");
      }
    }, 50);
    void closed.then(({ code, signal: exitSignal }) => {
      clearInterval(timer);
      const sent = readLog(logFile)
        .filter((entry) => entry.method === "sendMessage")
        .map((entry) => ({ chat: Number(entry.body?.chat_id), text: String(entry.body?.text) }));
      resolve({ code, signal: exitSignal, output, sent });
    });
  });
}
