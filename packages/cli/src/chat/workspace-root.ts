import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { resolveGitRoot } from "./directory-trust.js";

export interface WorkspaceRootResolutionDeps {
  readonly resolveGitRoot?: (workspaceRoot: string) => string | undefined;
  readonly hasOmegaDir?: (workspaceRoot: string) => boolean;
}

/** Return the filesystem's canonical spelling when the workspace exists. */
export function canonicalWorkspacePath(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolve an implicit chat workspace to the repository root, or to the nearest existing Omega store
 * outside a repository. Explicit workspaces remain authoritative, but all results are canonicalized
 * so symlinked routes and case-only spellings share one store and project identity.
 */
export function resolveWorkspaceRoot(
  startDirectory: string,
  explicitWorkspace?: string,
  deps: WorkspaceRootResolutionDeps = {},
): string {
  if (explicitWorkspace !== undefined) {
    return canonicalWorkspacePath(explicitWorkspace);
  }

  const start = canonicalWorkspacePath(startDirectory);
  const gitRoot = (deps.resolveGitRoot ?? resolveGitRoot)(start);
  if (gitRoot !== undefined && gitRoot.length > 0) {
    return canonicalWorkspacePath(gitRoot);
  }

  const hasOmegaDir = deps.hasOmegaDir ?? ((directory: string): boolean => existsSync(path.join(directory, ".omega")));
  let candidate = start;
  while (true) {
    if (hasOmegaDir(candidate)) {
      return canonicalWorkspacePath(candidate);
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return start;
    }
    candidate = parent;
  }
}
