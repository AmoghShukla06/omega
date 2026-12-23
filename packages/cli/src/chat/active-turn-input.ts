import { slashToken } from "../chat-slash-registry.js";
import type {
  ChatCommandPaletteRecord,
  ChatCommandTurnEffect
} from "./command-palette.js";

export type ChatActiveTurnInputDisposition = "queue" | "consume";

export const CHAT_ACTIVE_TURN_RECOVERY_COMMANDS = [
  "/activity --json",
  "/now --json",
  "/queue --json",
  "/retry --json",
  "/stop",
  "/cancel"
] as const;

export const CHAT_ACTIVE_TURN_IMMEDIATE_INSPECT_TOKENS = new Set([
  "/activity",
  "/now",
  "/queue",
  "/status"
]);

export interface ChatActiveTurnInputDecision {
  readonly disposition: ChatActiveTurnInputDisposition;
  readonly interrupt: boolean;
  readonly afterTurnCommand?: boolean;
  readonly immediateCommand?: boolean;
  readonly recoveryCommands?: typeof CHAT_ACTIVE_TURN_RECOVERY_COMMANDS;
  readonly notice?: string;
  readonly token?: string;
  readonly turnEffect?: ChatCommandTurnEffect;
}

export interface ChatActiveTurnInputOptions {
  readonly stopCommands?: ReadonlySet<string>;
  readonly maxPreviewChars?: number;
  readonly immediateInspectCommands?: boolean;
}

const DEFAULT_STOP_COMMANDS = new Set(["/stop", "/cancel"]);

export function resolveActiveTurnInputLine(
  line: string,
  records: readonly ChatCommandPaletteRecord[],
  options: ChatActiveTurnInputOptions = {}
): ChatActiveTurnInputDecision {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return { disposition: "consume", interrupt: false };
  }
  const stopCommands = options.stopCommands ?? DEFAULT_STOP_COMMANDS;
  const token = slashToken(trimmed);
  if (stopCommands.has(trimmed.toLowerCase())) {
    return {
      disposition: "consume",
      interrupt: true,
      token,
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
      notice: `active turn interrupted by ${token}; current request aborted and command was not queued`
    };
  }
  if (!trimmed.startsWith("/")) {
    return {
      disposition: "queue",
      interrupt: false,
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
      notice: `queued next-turn prompt after active turn: ${preview(trimmed, options.maxPreviewChars)}`
    };
  }
  const record = records.find((entry) => [entry.name, ...entry.aliases].some((candidate) => candidate.toLowerCase() === token));
  if (record === undefined) {
    return {
      disposition: "queue",
      interrupt: false,
      token,
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
      notice: `queued unknown slash input as next turn after active turn: ${preview(trimmed, options.maxPreviewChars)}`
    };
  }
  if (record.turnEffect === "command-only") {
    const immediateCommand = options.immediateInspectCommands === true && isImmediateInspectCommand(trimmed, token);
    return {
      disposition: "consume",
      interrupt: false,
      ...(immediateCommand ? { immediateCommand: true } : { afterTurnCommand: true }),
      token,
      turnEffect: record.turnEffect,
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
      notice: immediateCommand
        ? `running ${token === "/scripts" ? "script command" : "live inspect"} during active turn: ${preview(trimmed, options.maxPreviewChars)}`
        : `queued command-only slash after active turn: ${preview(trimmed, options.maxPreviewChars)}`
    };
  }
  return {
    disposition: "queue",
    interrupt: false,
    token,
    turnEffect: record.turnEffect,
    recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS,
    notice: `queued ${record.turnEffect} slash as next turn after active turn: ${preview(trimmed, options.maxPreviewChars)}`
  };
}

function preview(input: string, max = 80): string {
  const value = input.replace(/\s+/g, (space) => (space.includes("\n") ? " " : space));
  if (value.length <= max) {
    return value;
  }
  return `${value.slice(0, Math.max(0, max - 3))}...`;
}

function isImmediateInspectCommand(trimmed: string, token: string): boolean {
  if (token === "/scripts") return true;
  if (!CHAT_ACTIVE_TURN_IMMEDIATE_INSPECT_TOKENS.has(token)) {
    return false;
  }
  const args = trimmed.slice(token.length).trim().toLowerCase();
  return args.length === 0 || args === "--json";
}
