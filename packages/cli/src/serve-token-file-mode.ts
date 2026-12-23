import { statSync } from "node:fs";
import type { ServeToken } from "@omega/agent-server";
import { shellWord } from "./deploy-pasteable.js";
import { ownField } from "./own-fields.js";

/**
 * What to say about a reused token file that group or others can open, or undefined when there is nothing to say: only
 * its owner can, or the file holds no bearer token (a digest is no secret). resolveServeToken leaves the mode as it is.
 */
export function sharedTokenFileWarning(token: ServeToken): string | undefined {
  // Windows has no such mode bits.
  if (process.platform === "win32" || token.source !== "file") return undefined;
  const file = ownField(token, "file");
  if (file === undefined || ownField(token, "token") === undefined) return undefined;
  const mode = (statSync(file, { throwIfNoEntry: false })?.mode ?? 0) & 0o777;
  if ((mode & 0o077) === 0) return undefined;
  return `warning: token file ${file} is mode ${mode.toString(8).padStart(4, "0")}; run chmod 600 ${shellWord(file)}`;
}
