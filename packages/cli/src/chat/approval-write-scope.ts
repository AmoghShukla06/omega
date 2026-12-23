import path from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { isPathStrictlyInsideRoot } from "@omega/core";

/**
 * Does the path a file-edit card writes land INSIDE the workspace? The answer rides the approval
 * request as `workspaceContained`, and it is the only thing that lets the TUI open an edit card on
 * "once" (`tui/components/approval-default-tier.ts`) — so it is computed here, where the root is
 * known, never guessed from the card's text.
 *
 * Inside means: the path, resolved against the root, stays under the root lexically, AND — for a path
 * that already exists — its real path stays under the root's real path, so a symlink inside the
 * workspace that points out of it is not "inside". A missing root, an empty path, the root itself or
 * anything unreadable is `false`: unknown is never reported as inside.
 */
export function writeTargetInsideWorkspace(root: string | undefined, target: string): boolean {
  if (root === undefined || root.trim().length === 0 || target.trim().length === 0) return false;
  const base = path.resolve(root);
  const resolved = path.resolve(base, target);
  if (!isPathStrictlyInsideRoot(base, resolved)) return false;
  try {
    const realBase = realpathSync.native(base);
    const realTarget = realExistingPrefix(resolved);
    return realTarget === undefined || isPathStrictlyInsideRoot(realBase, realTarget);
  } catch {
    return false;
  }
}

/**
 * The real path of `target`, or — for a file that does not exist yet — of its nearest existing
 * ancestor with the remaining segments re-attached. Undefined when nothing on the way exists.
 * Throws for a link that leads nowhere: a write would create what it names, wherever that is.
 */
export function realExistingPrefix(target: string): string | undefined {
  const rest: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(realpathSync.native(current), ...rest.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink() === true) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    rest.push(path.basename(current));
    current = parent;
  }
}
