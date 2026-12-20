import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { parseProviderFailoverChain, type ProviderFailoverChainEntry } from "./durable-turn.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export interface ChatFailoverRuntimeState {
  readonly enabled: boolean;
  /** Comma-separated `provider:model` pairs, matching `chat.failover.chain`. */
  readonly chain: string;
}

export interface FailoverSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getState: () => ChatFailoverRuntimeState;
  readonly setState: (state: ChatFailoverRuntimeState) => void;
}

const FAILOVER_HELP_PROTOCOL = "omega-chat-failover-help/v0";
const FAILOVER_STATUS_PROTOCOL = "omega-chat-failover/v0";

export function createFailoverSlashCommand<Ctx>(
  input: FailoverSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/failover",
    summary: "show or change provider failover — /failover [on|off|chain=<provider:model,...>]",
    source: "builtin",
    acceptsArgs: true,
    match: (line) => slashToken(line) === "/failover",
    run: (line) => {
      const parsed = parseFailoverArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatFailoverError(line, parsed.json, parsed.reason));
        return;
      }
      if (parsed.action === "help") {
        writeOut(input.io, formatFailoverHelp(parsed.json));
        return;
      }
      const current = input.getState();
      if (parsed.action === "status") {
        writeOut(input.io, formatFailoverStatus(line.trim(), current, parsed.json));
        return;
      }
      if (parsed.action !== "set") return;
      const next: ChatFailoverRuntimeState = {
        enabled: parsed.enabled ?? current.enabled,
        chain: parsed.chain ?? current.chain,
      };
      input.setState(next);
      writeOut(input.io, formatFailoverStatus(line.trim(), next, parsed.json, true));
    },
  };
}

type ParsedFailoverArgs =
  | { readonly ok: true; readonly json: boolean; readonly action: "status" | "help" }
  | {
      readonly ok: true;
      readonly json: boolean;
      readonly action: "set";
      readonly enabled?: boolean;
      readonly chain?: string;
    }
  | { readonly ok: false; readonly json: boolean; readonly reason: string };

function parseFailoverArgs(line: string, globalJson: boolean): ParsedFailoverArgs {
  const args = line.trim().split(/\s+/u).slice(1);
  const json = globalJson || args.includes("--json");
  const values = args.filter((arg) => arg !== "--json");
  if (values.length === 0) return { ok: true, json, action: "status" };
  if (values.length === 1 && (values[0] === "help" || values[0] === "--help")) {
    return { ok: true, json, action: "help" };
  }

  let enabled: boolean | undefined;
  let chain: string | undefined;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    const lower = value.toLowerCase();
    if (lower === "on" || lower === "off") {
      if (enabled !== undefined) return { ok: false, json, reason: "duplicate enabled setting" };
      enabled = lower === "on";
      continue;
    }
    if (lower === "clear") {
      if (chain !== undefined) return { ok: false, json, reason: "duplicate chain setting" };
      chain = "";
      continue;
    }
    const separator = value.indexOf("=");
    if (separator <= 0) return { ok: false, json, reason: "expected on, off, clear, or key=value" };
    const key = value.slice(0, separator).toLowerCase();
    if (key === "enabled") {
      if (enabled !== undefined) return { ok: false, json, reason: "duplicate enabled setting" };
      const setting = value.slice(separator + 1).toLowerCase();
      if (setting !== "on" && setting !== "off" && setting !== "true" && setting !== "false") {
        return { ok: false, json, reason: "enabled must be on or off" };
      }
      enabled = setting === "on" || setting === "true";
      continue;
    }
    if (key === "chain") {
      if (chain !== undefined) return { ok: false, json, reason: "duplicate chain setting" };
      const raw = values
        .slice(index)
        .join(" ")
        .slice(separator + 1)
        .trim();
      const parsed = parseProviderFailoverChain(raw);
      if (!parsed.ok)
        return {
          ok: false,
          json,
          reason: parsed.reason.replace("OMEGA_BENCH_FAILOVER", "failover.chain"),
        };
      chain = raw;
      break;
    }
    return { ok: false, json, reason: `unknown setting ${JSON.stringify(key)}` };
  }
  return enabled === undefined && chain === undefined
    ? { ok: false, json, reason: "expected on, off, clear, or key=value" }
    : {
        ok: true,
        json,
        action: "set",
        ...(enabled !== undefined ? { enabled } : {}),
        ...(chain !== undefined ? { chain } : {}),
      };
}

function formatFailoverStatus(
  command: string,
  state: ChatFailoverRuntimeState,
  json: boolean,
  changed = false,
): string {
  const parsedChain = parseProviderFailoverChain(state.chain);
  const chain = parsedChain.ok ? parsedChain.entries.map(formatChainEntry) : [];
  const payload = {
    protocol: FAILOVER_STATUS_PROTOCOL,
    command,
    ok: true,
    changed,
    enabled: state.enabled,
    chain,
    ...(chain.length === 0 ? { fallback: "configured provider order" } : {}),
  };
  if (json) return `${JSON.stringify({ failover: payload })}\n`;
  return `\n  failover ${changed ? "updated" : "status"}: ${state.enabled ? "on" : "off"} · chain ${chain.length > 0 ? chain.join(", ") : "configured provider order"}\n`;
}

function formatChainEntry(entry: ProviderFailoverChainEntry): string {
  return `${entry.vendor}:${entry.model}`;
}

function formatFailoverHelp(json: boolean): string {
  const payload = {
    protocol: FAILOVER_HELP_PROTOCOL,
    command: "/failover --help",
    forms: [
      "/failover",
      "/failover on|off",
      "/failover chain=<provider:model,...>",
      "/failover clear",
      "/failover enabled=on|off chain=<provider:model,...>",
    ],
    setting: "chat.failover.enabled and chat.failover.chain",
    safety: { modelTurn: false, commandExecution: false, liveNetwork: false, readsSecrets: false },
  };
  if (json) return `${JSON.stringify({ failoverHelp: payload })}\n`;
  return [
    "",
    "  Provider failover",
    "  /failover                     show the current policy",
    "  /failover on|off              enable or disable automatic provider failover",
    "  /failover chain=<...>         set ordered provider:model targets",
    "  /failover clear               use configured provider order",
    "  Persist the same values as chat.failover.enabled and chat.failover.chain in config.",
    "",
  ].join("\n");
}

function formatFailoverError(line: string, json: boolean, reason: string): string {
  const payload = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/failover",
    reason: "invalid-failover-setting",
    detail: reason,
    next: "/failover --help",
  };
  if (json) return `${JSON.stringify({ commandError: payload })}\n`;
  return `\n  Command not run: /failover ${reason}.\n  Try: /failover --help\n`;
}
