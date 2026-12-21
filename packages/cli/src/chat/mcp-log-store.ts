import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { redactSecretsInText } from "@omega/core";
import { environmentSecretValues } from "../connect/known-secret-values.js";
import { connectHomeDir } from "../connect/store.js";

/** Keep diagnostics useful without allowing a noisy MCP server to fill the disk. */
export const MCP_SERVER_LOG_MAX_BYTES = 64 * 1024;
const MCP_SERVER_LOG_DIR = "mcp-logs";
const ANSI_ESCAPE = /\u001B(?:\][^\u0007]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~])/gu;

function logFileFor(name: string, env: NodeJS.ProcessEnv): string {
  const digest = createHash("sha256").update(name, "utf8").digest("hex").slice(0, 24);
  return path.join(connectHomeDir(env), MCP_SERVER_LOG_DIR, `${digest}.log`);
}

function safeLogText(
  text: string,
  secretValues: readonly string[],
  env: NodeJS.ProcessEnv,
): string {
  const withoutTerminalControls = text
    .replace(ANSI_ESCAPE, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, "");
  return redactSecretsInText(withoutTerminalControls, {
    values: [...environmentSecretValues(env), ...secretValues],
  });
}

function tailByBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  return bytes.subarray(bytes.length - maxBytes).toString("utf8");
}

/** Append one server-owned diagnostic chunk. Logging must never change MCP connection behavior. */
export function appendMcpServerLog(
  name: string,
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  secretValues: readonly string[] = [],
): void {
  if (text.length === 0) return;
  try {
    const file = logFileFor(name, env);
    const parent = path.dirname(file);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const safe = safeLogText(text, secretValues, env);
    const stamped = `[${new Date().toISOString()}] ${safe}`;
    let prior = "";
    try {
      prior = readFileSync(file, "utf8");
    } catch {
      /* first write */
    }
    writeFileSync(file, tailByBytes(prior + stamped, MCP_SERVER_LOG_MAX_BYTES), { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch {
    // A diagnostic file is best effort. A full or read-only home must not take down MCP.
  }
}

/** Record a complete bridge/probe failure, while the user-facing hint remains concise. */
export function recordMcpServerFailure(
  name: string,
  error: string,
  env: NodeJS.ProcessEnv = process.env,
  secretValues: readonly string[] = [],
): void {
  appendMcpServerLog(name, `bridge failure: ${error}\n`, env, secretValues);
}

/** Read only the bounded tail that is safe to show in a terminal. */
export function readMcpServerLog(name: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    return readFileSync(logFileFor(name, env), "utf8");
  } catch {
    return "";
  }
}

/** Human and machine surfaces share this wording so a hint always leads to the same log. */
export function formatMcpServerLog(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const content = readMcpServerLog(name, env);
  if (content.length === 0) {
    return `MCP logs for "${name}": none yet. The server's stderr and bridge failures will appear here.\n`;
  }
  return `MCP logs for "${name}" (latest ${MCP_SERVER_LOG_MAX_BYTES} bytes):\n${content}`;
}

export function mcpServerLogPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return logFileFor(name, env);
}
