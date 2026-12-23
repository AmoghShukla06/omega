/**
 * The tools the members of `omega society run` get on the fixed and tree routes without `--member-copies`: they read
 * and search the workspace, and change nothing. Built from core's toolkit, not from `chatTools`, so a run does not
 * load the whole chat before its first member starts.
 */
import { createCoreAgentToolkit, LocalSandbox, type ToolDefinition } from "@omega/core";
import { chatSandboxPolicy } from "../chat/sandbox-policy.js";

/** None of these writes a file or runs a command. */
export const SOCIETY_RUN_READ_TOOL_NAMES: readonly string[] = Object.freeze([
  "file_list",
  "file_read",
  "grep",
  "find_files",
]);

/** Each call runs in a sandbox rooted at the workspace under the chat's policy, so a path outside it is refused as in chat. */
export function createSocietyRunReadTools(workspaceRoot: string): ToolDefinition[] {
  return createCoreAgentToolkit({ maxOutputChars: 18_000 })
    .filter((tool) => SOCIETY_RUN_READ_TOOL_NAMES.includes(tool.name))
    .map(
      (tool): ToolDefinition => ({
        ...tool,
        execute: async (args, context) => {
          const sandbox = new LocalSandbox(chatSandboxPolicy(workspaceRoot));
          try {
            return await tool.execute(args, { ...context, sandbox });
          } finally {
            await sandbox.dispose?.().catch(() => undefined);
          }
        },
      }),
    );
}
