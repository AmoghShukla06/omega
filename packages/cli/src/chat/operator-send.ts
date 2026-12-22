import { createConnection } from "node:net";
import path from "node:path";
import { listLiveSessions } from "./live-sessions.js";
import { liveSessionsDir } from "./live-sessions.js";
import { OPERATOR_CHANNEL_PROTOCOL } from "./tui/operator-channel.js";

export interface ChatSendCommandIo {
  readonly stdout?: { write(text: string): unknown };
  readonly stderr?: { write(text: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
}

interface ChatSendResponse {
  readonly protocol?: string;
  readonly ok?: boolean;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly error?: string;
}

export async function chatSendCommand(
  args: readonly string[],
  io: ChatSendCommandIo = {},
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const json = args.includes("--json");
  if (args.includes("--help") || args.includes("-h")) {
    out.write("omega chat send --session <id> [--json] <prompt>\n");
    out.write("Submit a prompt to a running local TUI session and return its acknowledgement.\n");
    return 0;
  }
  const parsed = parseArgs(args);
  if (parsed.error !== undefined) {
    return sendUsageError(err, parsed.error);
  }
  const env = io.env ?? process.env;
  const sessionId = Object.hasOwn(parsed, "sessionId") ? parsed.sessionId : undefined;
  const live = listLiveSessions({ env }).filter((entry) => entry.sessionId === sessionId);
  if (live.length === 0) {
    return sendFailure(
      io,
      json,
      `no running Omega chat session has id "${sessionId}" (see: omega sessions --live)`,
    );
  }
  if (live.length > 1) {
    return sendFailure(io, json, `more than one running Omega chat session has id "${sessionId}"`);
  }
  const entry = live[0]!;
  const prompt = parsed.prompt;
  if (prompt === undefined) {
    return sendUsageError(err, "omega chat send needs a prompt");
  }
  const socketPath = entry.controlSocket ?? path.join(liveSessionsDir(env), `${entry.pid}.sock`);
  const response = await sendOperatorRequest(socketPath, prompt);
  if (!response.ok) {
    return sendFailure(io, json, response.error ?? "the TUI did not acknowledge the prompt");
  }
  const receipt = {
    ok: true,
    sessionId:
      (Object.hasOwn(response, "sessionId") ? response.sessionId : undefined) ?? entry.sessionId,
    ...(response.turnId !== undefined ? { turnId: response.turnId } : {}),
  };
  if (json) {
    out.write(`${JSON.stringify(receipt)}\n`);
  } else {
    out.write(
      `sent to ${receipt.sessionId}${receipt.turnId === undefined ? "" : ` (turn ${receipt.turnId})`}\n`,
    );
  }
  return 0;
}

function parseArgs(args: readonly string[]): {
  readonly sessionId?: string;
  readonly prompt?: string;
  readonly error?: string;
} {
  let sessionId: string | undefined;
  const prompt: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") continue;
    if (arg === "--session") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--") || value.trim().length === 0) {
        return { error: "--session needs a non-empty value" };
      }
      sessionId = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--session=")) {
      const value = arg.slice("--session=".length).trim();
      if (value.length === 0) return { error: "--session needs a non-empty value" };
      sessionId = value;
      continue;
    }
    if (arg.startsWith("--")) return { error: `unknown option for omega chat send: ${arg}` };
    prompt.push(arg);
  }
  if (sessionId === undefined) return { error: "omega chat send needs --session <id>" };
  const text = prompt.join(" ");
  if (text.trim().length === 0) return { error: "omega chat send needs a prompt" };
  return { sessionId, prompt: text };
}

function sendUsageError(err: { write(text: string): unknown }, message: string): number {
  err.write(`${message}\nomega chat send --session <id> [--json] <prompt>\n`);
  return 2;
}

function sendFailure(io: ChatSendCommandIo, json: boolean, error: string): number {
  if (json) {
    (io.stdout ?? process.stdout).write(`${JSON.stringify({ ok: false, error })}\n`);
  } else {
    (io.stderr ?? process.stderr).write(`omega chat send: ${error}\n`);
  }
  return 1;
}

function sendOperatorRequest(socketPath: string, text: string): Promise<ChatSendResponse> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const finish = (response: ChatSendResponse): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(response);
    };
    const timeout = setTimeout(
      () => finish({ ok: false, error: "the TUI operator channel did not respond" }),
      5_000,
    );
    timeout.unref?.();
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({ protocol: OPERATOR_CHANNEL_PROTOCOL, type: "submit", text })}\n`,
      );
    });
    socket.on("data", (chunk: string | Buffer) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timeout);
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch {
        finish({ ok: false, error: "the TUI returned an invalid acknowledgement" });
        return;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        finish({ ok: false, error: "the TUI returned an invalid acknowledgement" });
        return;
      }
      finish(parsed as ChatSendResponse);
    });
    socket.on("error", () => {
      clearTimeout(timeout);
      finish({ ok: false, error: `could not reach the TUI operator channel at ${socketPath}` });
    });
    socket.on("close", () => {
      if (!settled) {
        clearTimeout(timeout);
        finish({ ok: false, error: "the TUI operator channel closed without an acknowledgement" });
      }
    });
  });
}
