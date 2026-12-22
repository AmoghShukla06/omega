import { statSync } from "node:fs";
import path from "node:path";
import { valueAfter } from "./utils.js";

/**
 * The launch refusal for a `--workspace` that names no existing directory. Chat never creates the
 * folder: a typo would otherwise open a new empty project and write `.omega/` into it.
 */
export function chatWorkspaceFlagProblem(
  args: readonly string[],
  stat: (target: string) => { isDirectory(): boolean } = statSync,
): string | undefined {
  const value = valueAfter(args, "--workspace");
  if (value === undefined) return undefined;
  const resolved = path.resolve(value);
  let isDirectory: boolean;
  try {
    isDirectory = stat(resolved).isDirectory();
  } catch {
    return `omega chat did not start: --workspace ${resolved} does not exist. Create the folder first, or pick an existing one.\n`;
  }
  return isDirectory
    ? undefined
    : `omega chat did not start: --workspace ${resolved} is not a folder.\n`;
}
