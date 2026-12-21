import type { ChatConfig } from "./config.js";
import { valueAfter } from "./utils.js";

export interface ChatToolTimeoutPolicy {
  readonly toolTimeoutMs?: number;
  readonly toolTimeoutMsByTool?: Readonly<Record<string, number>>;
  readonly toolMaxTimeoutMs?: number;
  readonly toolMaxTimeoutMsByTool?: Readonly<Record<string, number>>;
  readonly mcpTimeoutMs?: number;
  readonly mcpTimeoutMsByServer?: Readonly<Record<string, number>>;
  readonly mcpMaxTimeoutMs?: number;
  readonly mcpMaxTimeoutMsByServer?: Readonly<Record<string, number>>;
}

function positiveTimeoutFlag(args: readonly string[], flag: string): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `${flag} needs a positive number of milliseconds (got ${JSON.stringify(raw)}).`,
    );
  }
  return parsed;
}

/**
 * Resolve the interactive chat timeout policy. Nothing is limited unless the operator sets a value:
 * a long build, a delegated agent or a tool waiting on the user must not be cut off by a default.
 * The exact Terminal-Bench release mode keeps every timeout off.
 */
export function resolveChatToolTimeoutPolicy(
  args: readonly string[],
  config: ChatConfig,
  terminalToolTimeoutMs: 0 | 60_000,
): ChatToolTimeoutPolicy {
  if (terminalToolTimeoutMs === 0) return {};
  const toolTimeoutMs = positiveTimeoutFlag(args, "--tool-timeout-ms") ?? config.toolTimeoutMs;
  const toolMaxTimeoutMs =
    positiveTimeoutFlag(args, "--tool-max-timeout-ms") ?? config.toolMaxTimeoutMs;
  const mcpTimeoutMs = positiveTimeoutFlag(args, "--mcp-timeout-ms") ?? config.mcpTimeoutMs;
  const mcpMaxTimeoutMs =
    positiveTimeoutFlag(args, "--mcp-max-timeout-ms") ?? config.mcpMaxTimeoutMs;
  return {
    ...(toolTimeoutMs !== undefined ? { toolTimeoutMs } : {}),
    ...(config.toolTimeoutMsByTool !== undefined
      ? { toolTimeoutMsByTool: config.toolTimeoutMsByTool }
      : {}),
    ...(toolMaxTimeoutMs !== undefined ? { toolMaxTimeoutMs } : {}),
    ...(config.toolMaxTimeoutMsByTool !== undefined
      ? { toolMaxTimeoutMsByTool: config.toolMaxTimeoutMsByTool }
      : {}),
    ...(mcpTimeoutMs !== undefined ? { mcpTimeoutMs } : {}),
    ...(config.mcpTimeoutMsByServer !== undefined
      ? { mcpTimeoutMsByServer: config.mcpTimeoutMsByServer }
      : {}),
    ...(mcpMaxTimeoutMs !== undefined ? { mcpMaxTimeoutMs } : {}),
    ...(config.mcpMaxTimeoutMsByServer !== undefined
      ? { mcpMaxTimeoutMsByServer: config.mcpMaxTimeoutMsByServer }
      : {}),
  };
}
