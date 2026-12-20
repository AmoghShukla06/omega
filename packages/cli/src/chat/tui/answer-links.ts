import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { splitEditorCommand } from "../input-source.js";
import { sanitizeLinkUrl } from "./markdown-format.js";

export interface AnswerLink {
  label: string;
  href: string;
  /** The local file behind a workspace link, when the reference resolved successfully. */
  filePath?: string;
  line?: number;
  column?: number;
}

const fileTarget = String.raw`(?:\/(?:[\w.-]+\/)*[\w-]+\.[a-z0-9]{1,12}|(?:\.\/)?(?:[\w.-]+\/)*[\w-]+\.[a-z0-9]{1,12})(?::\d+(?::\d+)?)?`;
const targets = new RegExp(`https?:\\/\\/[^\\s<>"'\\x60]+|${fileTarget}\\b`, "giu");
const fileReference = /^(.*?)(?::(\d+)(?::(\d+))?)?$/u;

/** Resolve files only when the reader asks. Keep terminal links inside one of the real workspaces. */
export function answerLinks(
  text: string,
  workspace?: string,
  additionalWorkspaces: readonly string[] = []
): AnswerLink[] {
  const found = new Map<string, AnswerLink>();
  const roots = uniqueWorkspaces([...additionalWorkspaces, ...(workspace === undefined ? [] : [workspace])]);
  let candidates = 0;
  for (const match of text.matchAll(targets)) {
    if (++candidates > 100 || found.size >= 20) break;
    if (match.index && !/[\s(`"'\[]/u.test(text[match.index - 1]!)) continue;
    const label = match[0].replace(/[.,;!?)\]]+$/u, "");
    try {
      const url = sanitizeLinkUrl(label);
      if (url) {
        const parsed = new URL(url);
        if (!parsed.username && !parsed.password) found.set(label, { label, href: parsed.href });
        continue;
      }
      const reference = parseFileReference(label);
      if (reference === undefined) continue;
      for (const rootName of roots) {
        const resolved = resolveFile(reference.path, rootName);
        if (resolved === undefined) continue;
        found.set(label, {
          label,
          href: pathToFileURL(resolved).href,
          filePath: resolved,
          ...(reference.line !== undefined ? { line: reference.line } : {}),
          ...(reference.column !== undefined ? { column: reference.column } : {})
        });
        break;
      }
    } catch {
      // The original plain text remains available for missing files and malformed URLs.
    }
  }
  return [...found.values()];
}

interface FileReference {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
}

function parseFileReference(label: string): FileReference | undefined {
  const match = fileReference.exec(label);
  if (match === null || match[1] === undefined || match[1].length === 0) return undefined;
  return {
    path: match[1],
    ...(match[2] !== undefined ? { line: Number(match[2]) } : {}),
    ...(match[3] !== undefined ? { column: Number(match[3]) } : {})
  };
}

function uniqueWorkspaces(workspaces: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const workspace of workspaces) {
    try {
      const root = realpathSync(workspace);
      if (!seen.has(root)) {
        seen.add(root);
        result.push(root);
      }
    } catch {
      // A completed lane can release its worktree between `/links` and `/links open`.
    }
  }
  return result;
}

function resolveFile(fileName: string, root: string): string | undefined {
  try {
    const file = realpathSync(path.resolve(root, fileName));
    const relative = path.relative(root, file);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !statSync(file).isFile()) return undefined;
    return file;
  } catch {
    return undefined;
  }
}

export interface OpenAnswerLinkOptions {
  /** Explicitly configured editor, otherwise OMEGA_EDITOR, VISUAL, EDITOR, then `code -g`. */
  readonly editorCommand?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawn?: (command: string, args: readonly string[]) => { readonly error?: Error; readonly status?: number | null };
}

export type OpenAnswerLinkResult =
  | { readonly ok: true; readonly command: string; readonly args: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/** Open a resolved local answer reference in the preferred editor, preserving its line when present. */
export function openAnswerLink(link: AnswerLink, options: OpenAnswerLinkOptions = {}): OpenAnswerLinkResult {
  if (link.filePath === undefined) return { ok: false, reason: "only workspace file references can be opened in an editor" };
  const env = options.env ?? process.env;
  const editorCommand = firstNonBlank(options.editorCommand, env.OMEGA_EDITOR, env.VISUAL, env.EDITOR, "code -g");
  const argv = splitEditorCommand(editorCommand);
  const command = argv.shift();
  if (command === undefined) return { ok: false, reason: "no editor command is configured" };
  const args = editorArgs(command, argv, link);
  const result = (options.spawn ?? defaultSpawn)(command, args);
  if (result.error !== undefined) return { ok: false, reason: `${editorCommand}: ${result.error.message}` };
  if (result.status !== undefined && result.status !== null && result.status !== 0) {
    return { ok: false, reason: `${editorCommand} exited with status ${result.status}` };
  }
  return { ok: true, command, args };
}

function firstNonBlank(...values: readonly (string | undefined)[]): string {
  return values.find((value) => value !== undefined && value.trim().length > 0)?.trim() ?? "code -g";
}

function editorArgs(command: string, configuredArgs: readonly string[], link: AnswerLink): string[] {
  const args = [...configuredArgs];
  const executable = path.basename(command).toLowerCase().replace(/\.(?:cmd|exe)$/u, "");
  if (executable === "code" || executable === "code-insiders") {
    if (!args.includes("-g") && !args.includes("--goto")) args.push("-g");
    args.push(locationFor(link));
  } else if ((executable === "vi" || executable === "vim" || executable === "nvim") && link.line !== undefined) {
    args.push(`+${link.line}`, link.filePath!);
  } else {
    args.push(link.line === undefined ? link.filePath! : locationFor(link));
  }
  return args;
}

function locationFor(link: AnswerLink): string {
  if (link.line === undefined) return link.filePath!;
  return `${link.filePath!}:${link.line}${link.column === undefined ? "" : `:${link.column}`}`;
}

function defaultSpawn(command: string, args: readonly string[]): { readonly error?: Error; readonly status?: number | null } {
  const result = spawnSync(command, [...args], { stdio: "inherit", shell: false });
  return {
    ...(result.error !== undefined ? { error: result.error } : {}),
    status: result.status
  };
}
