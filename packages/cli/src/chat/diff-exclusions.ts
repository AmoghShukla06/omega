import { realpathSync } from "node:fs";
import path from "node:path";
import { CHAT_FORBIDDEN_PATHS, chatForbiddenPaths } from "./sandbox-policy.js";

/** The protected workspace paths as a diff for a model names them; `.git` and Omega's own state never belong to one. */
export const CHAT_DIFF_LEFT_OUT = CHAT_FORBIDDEN_PATHS.filter(
  (entry) => entry !== ".git" && entry !== ".omega",
).join(", ");

/**
 * Git pathspecs that leave chat's protected paths out of a diff run in `workspaceRoot`. A diff that goes into a model prompt
 * is read by git, not by the sandbox, so it needs the same list `file_read` is checked against ({@link chatForbiddenPaths}).
 * A path is left out whether or not it exists now, because a diff also shows deleted lines.
 */
export function chatDiffExclusions(workspaceRoot: string): string[] {
  const root = path.resolve(workspaceRoot);
  const real = (target: string): string => {
    try {
      return realpathSync(target);
    } catch {
      return target;
    }
  };
  const realRoot = real(root);
  const inside = (base: string, target: string): string[] => {
    const relative = path.relative(base, target);
    return relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
      ? []
      : [relative.split(path.sep).join("/")];
  };
  const protectedPaths = chatForbiddenPaths(root).flatMap((entry) => {
    const absolute = path.resolve(root, entry);
    return [...inside(root, absolute), ...inside(realRoot, real(absolute))];
  });
  // git compares names as stored; on a disk that ignores case, another spelling is the same file.
  const magic =
    process.platform === "darwin" || process.platform === "win32"
      ? "exclude,literal,icase"
      : "exclude,literal";
  return [...new Set(protectedPaths)]
    .filter((entry) => entry !== ".git")
    .map((entry) => `:(${magic})${entry}`);
}
