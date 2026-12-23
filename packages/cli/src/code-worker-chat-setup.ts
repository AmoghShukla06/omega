import { readFile } from "node:fs/promises";
import {
  parseOmegaTerminalWorkerProfile,
  type OmegaTerminalWorkerProfile
} from "@omega/code-worker-adapter";
import type { AgentSpec, JsonObject, JsonValue } from "@omega/core";
import { readStdinBounded } from "./stdin-input.js";

export interface CodeWorkerChatTaskIo {
  readonly stdin?: Pick<NodeJS.ReadStream, "on" | "once" | "resume" | "setEncoding">;
}

export async function codeWorkerTaskFromArgs(args: readonly string[], io: CodeWorkerChatTaskIo): Promise<string | undefined> {
  const direct = valueAfter(args, "--task") ?? valueAfter(args, "--input") ?? valueAfter(args, "--prompt");
  if (direct !== undefined) {
    return direct;
  }
  const file = valueAfter(args, "--task-file") ?? valueAfter(args, "--input-file") ?? valueAfter(args, "--prompt-file");
  if (file !== undefined) {
    return readFile(file, "utf8");
  }
  if (hasFlag(args, "--stdin")) {
    return readStdin(io.stdin);
  }
  return firstPositional(args, CODE_WORKER_CHAT_VALUE_FLAGS);
}

export async function terminalWorkerProfileFromArgs(args: readonly string[]): Promise<OmegaTerminalWorkerProfile | undefined> {
  const profilePath = valueAfter(args, "--profile") ?? valueAfter(args, "--terminal-profile");
  if (profilePath === undefined) {
    return undefined;
  }
  return parseOmegaTerminalWorkerProfile(JSON.parse(await readFile(profilePath, "utf8")) as unknown);
}

/**
 * The shell the worker's terminal tools run in: its sandbox is local, so it is this machine's. Models default
 * to GNU tools; on macOS, GNU `sed -i 's/a/b/' file` makes BSD sed read the script as a backup suffix and fail.
 */
function shellPlatformNote(platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return "terminal.exec runs on macOS with BSD tools, not GNU: in-place sed is `sed -i '' 's/old/new/g' file`.";
  }
  if (platform === "win32") return "terminal.exec runs on Windows.";
  return `terminal.exec runs on ${platform === "linux" ? "Linux" : platform} with its usual userland.`;
}

export function codeWorkerAgentFromArgs(
  args: readonly string[],
  providerId: string,
  profile: OmegaTerminalWorkerProfile | undefined,
  platform: NodeJS.Platform = process.platform
): AgentSpec {
  const temperature = numberArg(args, "--temperature");
  // Read-only terminal tools (terminal.read_file/terminal.list_files) may overlap within a turn; the
  // runtime keeps terminal.exec/terminal.write_file serial in order. Default 4, overridable.
  const toolConcurrencyArg = numberArg(args, "--tool-concurrency");
  const toolConcurrency = toolConcurrencyArg !== undefined && toolConcurrencyArg >= 1 ? Math.floor(toolConcurrencyArg) : 4;
  const instructionParts = [
    "You are Omega's no-UI code-worker prototype: a terminal-native software engineering agent running inside OmegaRuntime.",
    "Use the terminal tools to inspect files, edit only what the task requires, and run focused verification before answering.",
    "Make every edit with terminal.write_file or terminal.exec: code shown only in your answer changes nothing. " +
      "A non-zero exit code means the command failed; fix it and check the file before you say the edit is done.",
    shellPlatformNote(platform),
    "Prefer small, evidence-backed changes. Keep final answers concise and include what changed and what was verified.",
    "Never print secret values. Treat the sandbox root as the workspace boundary.",
    valueAfter(args, "--instructions")
  ].filter((part): part is string => part !== undefined && part.trim() !== "");

  return {
    id: valueAfter(args, "--agent-id") ?? "omega-code-worker",
    name: valueAfter(args, "--name") ?? "Omega Code Worker",
    instructions: instructionParts.join("\n"),
    model: providerId,
    ...(temperature !== undefined ? { temperature } : {}),
    toolConcurrency,
    tools: [
      "terminal.exec",
      "terminal.read_file",
      "terminal.write_file",
      "terminal.list_files",
      ...(codeWorkerServerUrlFromArgs(args) !== undefined || valueAfter(args, "--mailbox-store") !== undefined || valueAfter(args, "--agent-mailbox-store") !== undefined
        ? ["code_worker.ask_supervisor"]
        : [])
    ],
    memory: {
      enabled: true,
      scopes: ["session"],
      writeUserMessages: hasFlag(args, "--write-memory"),
      writeAssistantMessages: hasFlag(args, "--write-memory"),
      tags: ["code-worker", "terminal"]
    },
    learning: {
      mode: "candidate",
      scopes: ["session"],
      minConfidence: 0.7
    },
    sandbox: {
      mode: "local",
      root: valueAfter(args, "--sandbox-root") ?? valueAfter(args, "--cwd") ?? ".",
      inheritEnv: hasFlag(args, "--inherit-env")
    },
    metadata: cleanJsonObject({
      surface: "omega-code-worker-chat",
      noUiPrototype: true,
      terminalWorkerProfileId: profile?.profileId
    })
  };
}

const CODE_WORKER_CHAT_VALUE_FLAGS = [
  "--task",
  "--input",
  "--prompt",
  "--task-file",
  "--input-file",
  "--prompt-file",
  "--sandbox-root",
  "--cwd",
  "--profile",
  "--terminal-profile",
  "--forged-tool-store",
  "--provider",
  "--provider-id",
  "--model",
  "--base-url",
  "--api-key",
  "--api-key-env",
  "--env-file",
  "--agent-id",
  "--name",
  "--instructions",
  "--tool-concurrency",
  "--session-id",
  "--workspace-id",
  "--created-at",
  "--max-turns",
  "--confine-shell",
  // The Claude Code route's own value flags (`--provider claude-code`, F-L04-03).
  "--permission-mode",
  "--claude-bin",
  "--temperature",
  "--max-stdout-chars",
  "--max-stderr-chars",
  "--tool-timeout-ms",
  "--metadata-json",
  "--out",
  "--trace-out",
  "--store",
  "--delegated-work-store",
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--mailbox-session-id",
  "--mailbox-id",
  "--mailbox-objective",
  "--mailbox-thread-id",
  "--mailbox-parent-delivery-id",
  "--mailbox-task-delivery-id",
  "--mailbox-result-delivery-id",
  "--conversation-id",
  "--continuity-store",
  "--continuity-mailbox-store",
  "--continuity-session-id",
  "--interactive-session-store",
  "--worker-session-store",
  "--resume-interactive-session",
  "--resume-worker-session",
  "--resume-session-record",
  "--interactive-session-record-id",
  "--interactive-session-receipt-id",
  "--interactive-session-source",
  "--interactive-session-tag",
  "--interactive-session-evidence-ref",
  "--interactive-session-artifact-ref",
  "--interactive-context-turns",
  "--interactive-context-turn-max-chars",
  "--interactive-context-max-chars",
  "--record-id",
  "--delegated-record-id",
  "--patch-out",
  "--patch-base",
  "--base-ref",
  "--workspace-ref",
  "--worktree-lease-id",
  "--patch-capture-id",
  "--patch-record-id",
  "--patch-capture-record-id",
  "--patch-source",
  "--patch-summary",
  "--max-diff-bytes",
  "--max-files",
  "--max-untracked-files",
  "--delegated-session-id",
  "--plan-id",
  "--work-item-id",
  "--worker",
  "--worker-kind",
  "--worker-name",
  "--integrator",
  "--integrator-kind",
  "--integrator-name",
  "--source",
  "--tag",
  "--evidence-ref"
] as const;

async function readStdin(stdin: CodeWorkerChatTaskIo["stdin"]): Promise<string> {
  if (stdin === undefined) {
    return "";
  }
  return readStdinBounded(stdin);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function firstPositional(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  const skipNext = new Set<number>();
  for (let index = 0; index < args.length; index += 1) {
    if (valueFlags.includes(args[index]!)) {
      skipNext.add(index + 1);
    }
  }
  return args.find((value, index) => !skipNext.has(index) && !value.startsWith("--"));
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function numberArg(args: readonly string[], flag: string): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected numeric value for ${flag} (the value given is not shown).`);
  }
  return parsed;
}

function codeWorkerServerUrlFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}
