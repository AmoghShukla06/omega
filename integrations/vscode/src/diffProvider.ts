/**
 * Inline Diff Preview & Workspace Apply Provider for the Omega VS Code / Cursor extension.
 *
 * Registers the `omega-diff:` virtual document scheme so proposed ACP edits can be
 * opened side-by-side via `vscode.diff` before the developer clicks Apply or Reject.
 */

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import type {
  VsCodeApi,
  VsCodeDisposable,
  VsCodeEventEmitter,
  VsCodeTextDocumentContentProvider,
  VsCodeUri
} from "./vscode-types.js";

export const OMEGA_DIFF_SCHEME = "omega-diff";

export interface ProposedFileDiff {
  readonly id: string;
  readonly filePath: string;
  readonly oldText: string;
  readonly newText: string;
  readonly title?: string;
}

export class OmegaDiffProvider implements VsCodeTextDocumentContentProvider, VsCodeDisposable {
  private readonly vscode: VsCodeApi;
  private readonly workspaceRoot: string;
  private readonly emitter: VsCodeEventEmitter<VsCodeUri>;
  private readonly diffs = new Map<string, ProposedFileDiff>();
  private readonly contents = new Map<string, string>();
  private nextDiffId = 1;

  readonly onDidChange: (listener: (uri: VsCodeUri) => void) => VsCodeDisposable;

  constructor(vscode: VsCodeApi, workspaceRoot: string) {
    this.vscode = vscode;
    this.workspaceRoot = workspaceRoot;
    this.emitter = new vscode.EventEmitter<VsCodeUri>();
    this.onDidChange = this.emitter.event;
  }

  /** Store a proposed diff from ACP `tool_call_update` and return its tracking id. */
  registerDiff(input: {
    readonly filePath: string;
    readonly oldText: string | null;
    readonly newText: string;
    readonly title?: string;
  }): ProposedFileDiff {
    const id = `diff-${this.nextDiffId++}`;
    const resolvedPath = path.isAbsolute(input.filePath)
      ? input.filePath
      : path.resolve(this.workspaceRoot, input.filePath);
    const diff: ProposedFileDiff = {
      id,
      filePath: resolvedPath,
      oldText: input.oldText ?? "",
      newText: input.newText,
      ...(input.title !== undefined ? { title: input.title } : {})
    };
    this.diffs.set(id, diff);

    const beforeUri = this.uriFor(id, "before", path.basename(resolvedPath));
    const afterUri = this.uriFor(id, "after", path.basename(resolvedPath));
    this.contents.set(beforeUri.toString(), diff.oldText);
    this.contents.set(afterUri.toString(), diff.newText);
    this.emitter.fire(beforeUri);
    this.emitter.fire(afterUri);
    return diff;
  }

  getDiff(diffId: string): ProposedFileDiff | undefined {
    return this.diffs.get(diffId);
  }

  listPendingDiffs(): readonly ProposedFileDiff[] {
    return [...this.diffs.values()];
  }

  provideTextDocumentContent(uri: VsCodeUri): string {
    return this.contents.get(uri.toString()) ?? "";
  }

  /** Open side-by-side VS Code diff editor for a registered proposal. */
  async previewDiff(diffId: string): Promise<boolean> {
    const diff = this.diffs.get(diffId);
    if (!diff) return false;
    const base = path.basename(diff.filePath);
    const leftUri = this.uriFor(diff.id, "before", base);
    const rightUri = this.uriFor(diff.id, "after", base);
    const label = diff.title ?? `Omega Proposed Edit: ${base}`;
    await this.vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, label, {
      preserveFocus: true,
      preview: true,
    });
    return true;
  }

  /** Apply a proposed diff to the target workspace file (refuses paths escaping workspaceRoot, including symlink escapes). */
  async applyDiff(diffId: string): Promise<{ readonly applied: boolean; readonly filePath?: string; readonly error?: string }> {
    const diff = this.diffs.get(diffId);
    if (!diff) return { applied: false, error: `Unknown diff id: ${diffId}` };

    const resolvedRoot = path.resolve(this.workspaceRoot);
    const resolvedTarget = path.resolve(resolvedRoot, diff.filePath);
    const lexicalRel = path.relative(resolvedRoot, resolvedTarget);
    if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
      return { applied: false, error: `Refused diff outside workspace root: ${diff.filePath}` };
    }

    const realRoot = resolveRealPathWithAncestors(resolvedRoot);
    const realTarget = resolveRealPathWithAncestors(resolvedTarget);
    if (realRoot === undefined || realTarget === undefined) {
      return { applied: false, error: `Refused diff outside workspace root: ${diff.filePath}` };
    }
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return { applied: false, error: `Refused diff outside workspace root: ${diff.filePath}` };
    }

    const targetUri = this.vscode.Uri.file(diff.filePath);
    await this.vscode.workspace.fs.writeFile(targetUri, Buffer.from(diff.newText, "utf8"));
    this.removeDiff(diffId);
    return { applied: true, filePath: diff.filePath };
  }

  /** Mark a proposed diff accepted by an external approval flow; the caller performs the write. */
  acceptDiff(diffId: string): boolean {
    if (!this.diffs.has(diffId)) return false;
    this.removeDiff(diffId);
    return true;
  }

  /** Discard a proposed diff without writing to disk. */
  rejectDiff(diffId: string): boolean {
    if (!this.diffs.has(diffId)) return false;
    this.removeDiff(diffId);
    return true;
  }

  dispose(): void {
    this.diffs.clear();
    this.contents.clear();
    this.emitter.dispose();
  }

  private removeDiff(diffId: string): void {
    const diff = this.diffs.get(diffId);
    if (!diff) return;
    const base = path.basename(diff.filePath);
    this.contents.delete(this.uriFor(diffId, "before", base).toString());
    this.contents.delete(this.uriFor(diffId, "after", base).toString());
    this.diffs.delete(diffId);
  }

  private uriFor(diffId: string, side: "before" | "after", filename: string): VsCodeUri {
    return this.vscode.Uri.parse(`${OMEGA_DIFF_SCHEME}:/${diffId}/${side}/${encodeURIComponent(filename)}`);
  }
}

const MAX_SYMLINK_DEPTH = 20;

/**
 * Resolve `targetPath` via `fs.realpathSync`, walking up to the nearest existing ancestor when
 * the leaf file does not exist yet, and following dangling symlinks so symlink escapes fail closed.
 * Returns `undefined` if a symlink loop or unreadable symlink prevents canonical resolution.
 */
function resolveRealPathWithAncestors(targetPath: string, depth = 0): string | undefined {
  if (depth > MAX_SYMLINK_DEPTH) return undefined;
  const resolved = path.resolve(targetPath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return undefined;
    }
  }
  // Check if `resolved` itself is a dangling symlink pointing outside workspaceRoot.
  try {
    const stat = lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      const linkTarget = readlinkSync(resolved);
      const next = path.resolve(path.dirname(resolved), linkTarget);
      return resolveRealPathWithAncestors(next, depth + 1);
    }
  } catch {
    // Path does not exist as a symlink either; walk up to nearest existing ancestor.
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  const realParent = resolveRealPathWithAncestors(parent, depth);
  if (realParent === undefined) return undefined;
  return path.join(realParent, path.basename(resolved));
}
