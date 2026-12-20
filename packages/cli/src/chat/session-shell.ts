import { randomUUID } from "node:crypto";
import {
  createShellSessionTool,
  type JsonObject,
  type JsonValue,
  type Sandbox,
  type ShellSessionToolOptions,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";

/** The shell shared by model calls and operator `!` commands for one chat session. */
export interface ChatShellExecutionResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly signal?: string;
  readonly cancelled?: boolean;
  readonly session?: { readonly cwd: string };
}

export interface ChatShellSession {
  /** The session-aware replacement for the ordinary `shell` tool. */
  readonly tool: ToolDefinition;
  /** Execute a command through the same session state as the model-facing tool. */
  readonly run: (
    command: string,
    sandbox: Sandbox,
    signal?: AbortSignal,
  ) => Promise<ChatShellExecutionResult>;
  /** Set the directory exposed to skill scripts as `OMEGA_SKILL_DIR`. */
  readonly setSkillRoot: (root: string | undefined) => void;
  /** Drop the session state at chat teardown. */
  readonly close: () => void;
}

export type ChatShellSessionOptions = Pick<
  ShellSessionToolOptions,
  | "defaultTimeoutMs"
  | "maxOutputChars"
  | "shellApproval"
  | "permissionController"
  | "permissionEnforcement"
  | "loginShell"
>;

/**
 * Build one stateful shell for a chat session. Core's session tool keys state by run id, while chat creates a new
 * runtime run for each turn; this adapter gives every turn and every `!` command the same private session key.
 */
export function createChatShellSession(options: ChatShellSessionOptions = {}): ChatShellSession {
  const runId = `chat-shell-${randomUUID()}`;
  const kit = createShellSessionTool(options);
  let skillRoot: string | undefined;

  const commandForExecution = (command: string): string => {
    if (skillRoot === undefined) return command;
    return `export OMEGA_SKILL_DIR=${shellQuote(skillRoot)}\n${command}`;
  };
  const execute = async (input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> => {
    const command =
      typeof input.command === "string" ? commandForExecution(input.command) : input.command;
    return await kit.tool.execute(
      { ...input, ...(command === undefined ? {} : { command }) },
      { ...context, runId },
    );
  };
  const tool: ToolDefinition = { ...kit.tool, execute };

  return {
    tool,
    run: async (command, sandbox, signal) => {
      const context = {
        sandbox,
        runId,
        ...(signal !== undefined ? { signal } : {}),
      } as unknown as ToolExecutionContext; // the session tool reads only sandbox, runId and signal
      const result = await execute({ command }, context);
      if (result === null || typeof result !== "object" || Array.isArray(result)) {
        throw new Error("The shell session returned an invalid result.");
      }
      return result as unknown as ChatShellExecutionResult;
    },
    setSkillRoot: (root) => {
      skillRoot = root;
    },
    close: () => {
      kit.close(runId);
    },
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
