import { statSync } from "node:fs";
import path from "node:path";
import { valueAfter } from "./utils.js";

/** The resolved workspace used by chat, including an injected workspace in library callers. */
export function chatLaunchWorkspaceRoot(
  args: readonly string[],
  workspace?: string,
): string {
  const explicit = workspace ?? valueAfter(args, "--workspace") ?? args
    .find((token) => token.startsWith("--workspace="))
    ?.slice("--workspace=".length);
  return path.resolve(explicit ?? process.cwd());
}

/**
 * Refuse an unusable local workspace before chat reads config or mounts the TUI.
 * Returns a complete CLI error line, or undefined when the root is an existing directory.
 */
export function workspaceRootLaunchError(
  args: readonly string[],
  workspace?: string,
): string | undefined {
  const root = chatLaunchWorkspaceRoot(args, workspace);
  try {
    if (statSync(root).isDirectory()) return undefined;
    return `omega chat did not start: workspace is not a folder: ${root}.\n`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return `omega chat did not start: workspace not found: ${root}.\n`;
    }
    return `omega chat did not start: workspace could not be inspected: ${root}.\n`;
  }
}
