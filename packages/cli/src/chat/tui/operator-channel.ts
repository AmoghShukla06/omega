import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { liveSessionsDir } from "../live-sessions.js";

export const OPERATOR_CHANNEL_PROTOCOL = "omega-tui-operator/v1";
export const OPERATOR_CHANNEL_MAX_TEXT_BYTES = 4 * 1024 * 1024;

export interface OperatorSubmitResult {
  readonly accepted: boolean;
  readonly turnId?: string;
  readonly error?: string;
}

export interface OperatorChannelRequest {
  readonly protocol: typeof OPERATOR_CHANNEL_PROTOCOL;
  readonly type: "submit";
  readonly text: string;
  readonly requestId?: string;
}

export interface OperatorChannelResponse {
  readonly protocol: typeof OPERATOR_CHANNEL_PROTOCOL;
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly error?: string;
}

export interface OperatorChannel {
  readonly socketPath: string;
  readonly close: () => void;
}

export function operatorSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  pid = process.pid,
): string {
  return path.join(liveSessionsDir(env), `${pid}.sock`);
}

export function createOperatorChannel(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly pid?: number;
  readonly sessionId: () => string | undefined;
  readonly submit: (text: string) => OperatorSubmitResult;
}): OperatorChannel {
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const socketPath = operatorSocketPath(env, pid);
  const dir = path.dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    rmSync(socketPath, { force: true });
  } catch {
    /* a stale endpoint is safe to replace */
  }

  let closed = false;
  const server = createServer((socket) => handleConnection(socket, options));
  server.on("listening", () => {
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      /* the endpoint remains protected by its 0700 parent */
    }
  });
  server.on("error", () => {
    // The operator channel is an optional automation surface. A failed bind must never take down chat.
  });
  try {
    server.listen(socketPath);
  } catch {
    server.close();
  }

  return {
    socketPath,
    close: () => {
      if (closed) return;
      closed = true;
      try {
        server.close();
      } catch {
        /* already closed */
      }
      try {
        rmSync(socketPath, { force: true });
      } catch {
        /* best effort */
      }
    },
  };
}

function handleConnection(
  socket: Socket,
  options: {
    readonly sessionId: () => string | undefined;
    readonly submit: (text: string) => OperatorSubmitResult;
  },
): void {
  socket.setEncoding("utf8");
  let buffer = "";
  let handled = false;
  const respond = (response: OperatorChannelResponse): void => {
    if (handled) return;
    handled = true;
    try {
      socket.end(`${JSON.stringify(response)}\n`);
    } catch {
      socket.destroy();
    }
  };
  socket.on("data", (chunk: string | Buffer) => {
    if (handled) return;
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (Buffer.byteLength(buffer, "utf8") > OPERATOR_CHANNEL_MAX_TEXT_BYTES + 8192) {
      respond({
        protocol: OPERATOR_CHANNEL_PROTOCOL,
        ok: false,
        error: "operator request is too large",
      });
      return;
    }
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    const line = buffer.slice(0, newline).trim();
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      respond({
        protocol: OPERATOR_CHANNEL_PROTOCOL,
        ok: false,
        error: "operator request is not valid JSON",
      });
      return;
    }
    const parsed = parseRequest(request);
    if (parsed.error !== undefined || parsed.request === undefined) {
      respond({
        protocol: OPERATOR_CHANNEL_PROTOCOL,
        ok: false,
        error: parsed.error ?? "operator request is invalid",
      });
      return;
    }
    const parsedRequest = parsed.request;
    let result: OperatorSubmitResult;
    try {
      result = options.submit(parsedRequest.text);
    } catch {
      result = { accepted: false, error: "the TUI could not accept the prompt" };
    }
    const sessionId = options.sessionId();
    respond({
      protocol: OPERATOR_CHANNEL_PROTOCOL,
      ok: result.accepted,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(parsedRequest.requestId !== undefined ? { requestId: parsedRequest.requestId } : {}),
      ...(result.turnId !== undefined ? { turnId: result.turnId } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
  });
  socket.on("error", () => socket.destroy());
}

function parseRequest(value: unknown): {
  readonly request?: OperatorChannelRequest;
  readonly error?: string;
} {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { error: "operator request must be an object" };
  }
  const request = value as Record<string, unknown>;
  if (request.protocol !== OPERATOR_CHANNEL_PROTOCOL || request.type !== "submit") {
    return { error: "unsupported operator request" };
  }
  if (typeof request.text !== "string" || request.text.trim().length === 0) {
    return { error: "operator prompt must not be empty" };
  }
  if (Buffer.byteLength(request.text, "utf8") > OPERATOR_CHANNEL_MAX_TEXT_BYTES) {
    return { error: "operator prompt exceeds the 4 MiB limit" };
  }
  return {
    request: {
      protocol: OPERATOR_CHANNEL_PROTOCOL,
      type: "submit",
      text: request.text,
      ...(typeof request.requestId === "string" ? { requestId: request.requestId } : {}),
    },
  };
}
