import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * `<workspace>/<parts…>`, made one real folder at a time. A repository can commit any of those folders as a link
 * to anywhere, so a link (or anything that is not a folder) on the way, or a result outside the workspace, gives
 * undefined and nothing is written there. Open the file inside with O_EXCL|O_NOFOLLOW so a link planted at its
 * name is refused too.
 */
export function containedWorkspaceDir(
  workspaceRoot: string,
  parts: readonly string[],
): string | undefined {
  const root = realpathSync(workspaceRoot);
  let dir = root;
  for (const part of parts) {
    dir = path.join(dir, part);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
    }
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
  }
  return realpathSync(dir).startsWith(`${root}${path.sep}`)
    ? path.join(path.resolve(workspaceRoot), ...parts)
    : undefined;
}
