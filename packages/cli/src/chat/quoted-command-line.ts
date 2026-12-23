import { formatOmegaShellArgv, type JsonObject } from "@omega/core";
import { stringArg } from "./utils.js";

/**
 * An argument-list call as one shell line that keeps every word's boundaries, or undefined when there
 * is no argument list. `commandLineFromArgs` (utils.ts) joins with spaces, so `["restore", ":!x -S"]` would
 * read as a `-S` flag: a risk grader rates both lines and keeps the higher.
 */
export function quotedCommandLineFromArgs(args: JsonObject): string | undefined {
  const command = stringArg(args, "command");
  const list = args.args;
  if (command === undefined || !Array.isArray(list) || list.length === 0) return undefined;
  return formatOmegaShellArgv([
    command,
    ...list.filter((value): value is string => typeof value === "string"),
  ]);
}
