import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnDetached } from "../background-worktree-actions.js";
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

type LinkCandidate = { readonly label: string; readonly start: number; readonly end: number };

const lineSuffix = String.raw`(?::\d+(?::\d+)?)?`;
const fileTarget = String.raw`(?:\/|\.\/|~\/)?(?:[\w.-]+\/)*[\w-]+\.[a-z0-9]{1,12}${lineSuffix}`;
const targets = new RegExp(`https?:\\/\\/[^\\s<>"'\\x60]+|${fileTarget}\\b`, "giu");
const quotedTargets = new RegExp(
  String.raw`(["'\x60])((?:(?!\1)[^\r\n\\])+\.[a-z0-9]{1,12}${lineSuffix})\1`,
  "giu",
);
const fileReference = /^(.*?)(?::(\d+)(?::(\d+))?)?$/u;
const MAX_CANDIDATES = 100;

/** Quoted targets may hold spaces; a quoted one wins over the plain ones inside it. */
function candidatesIn(text: string): LinkCandidate[] {
  const candidates: LinkCandidate[] = [];
  for (const match of text.matchAll(quotedTargets)) {
    if (candidates.length >= MAX_CANDIDATES) break;
    candidates.push({ label: match[2]!, start: match.index, end: match.index + match[0].length });
  }
  let plain = 0;
  for (const match of text.matchAll(targets)) {
    if (++plain > MAX_CANDIDATES) break;
    if (match.index > 0 && !/[\s(`"'\[]/u.test(text[match.index - 1]!)) continue;
    candidates.push({ label: match[0], start: match.index, end: match.index + match[0].length });
  }
  return candidates.sort((a, b) => a.start - b.start || b.end - a.end);
}

/**
 * Resolve files only when the reader asks. Keep terminal links inside one of the real workspaces: the
 * main workspace first, a background lane's worktree only for a file the main workspace does not have.
 */
export function answerLinks(
  text: string,
  workspace?: string,
  additionalWorkspaces: readonly string[] = [],
  home: string = homedir(),
): AnswerLink[] {
  const found = new Map<string, AnswerLink>();
  const roots = uniqueWorkspaces([
    ...(workspace === undefined ? [] : [workspace]),
    ...additionalWorkspaces,
  ]);
  let previousEnd = -1;
  for (const candidate of candidatesIn(text)) {
    if (found.size >= 20) break;
    if (candidate.start < previousEnd) continue;
    previousEnd = candidate.end;
    const label = candidate.label.replace(/[.,;!?)\]]+$/u, "");
    try {
      const url = sanitizeLinkUrl(label);
      if (url) {
        const parsed = new URL(url);
        if (!parsed.username && !parsed.password) found.set(label, { label, href: parsed.href });
        continue;
      }
      const reference = parseFileReference(label);
      if (reference === undefined) continue;
      const fileName = reference.path.startsWith("~/")
        ? path.join(home, reference.path.slice(2))
        : reference.path;
      for (const rootName of roots) {
        const resolved = resolveFile(fileName, rootName);
        if (resolved === undefined) continue;
        found.set(label, {
          label,
          href: pathToFileURL(resolved).href,
          filePath: resolved,
          ...(reference.line !== undefined ? { line: reference.line } : {}),
          ...(reference.column !== undefined ? { column: reference.column } : {}),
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
    ...(match[3] !== undefined ? { column: Number(match[3]) } : {}),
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
    if (relative.startsWith("..") || path.isAbsolute(relative) || !statSync(file).isFile())
      return undefined;
    return file;
  } catch {
    return undefined;
  }
}

type EditorRun = { readonly error?: Error; readonly status?: number | null };

export interface OpenAnswerLinkOptions {
  /** Explicitly configured editor, otherwise OMEGA_EDITOR, VISUAL, EDITOR, then `code -g`. */
  readonly editorCommand?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Runs a terminal editor in the foreground (default: `spawnSync` with the terminal inherited). */
  readonly spawn?: (command: string, args: readonly string[]) => EditorRun;
  /** Starts a GUI editor without waiting for it (default: a detached process). */
  readonly spawnDetached?: (
    command: string,
    args: readonly string[],
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  /**
   * Hands the terminal to a terminal editor for the duration of `run`: the TUI leaves raw mode and its
   * keyboard, mouse and paste modes first and repaints afterwards. Returns `undefined` when it cannot
   * now (a turn is running). Absent, terminal editors are not opened.
   */
  readonly suspendTerminal?: (run: () => EditorRun) => EditorRun | undefined;
}

/** Editors that open their own window: started detached, never waited for. */
const GUI_EDITORS = new Set([
  "code",
  "code-insiders",
  "codium",
  "cursor",
  "windsurf",
  "subl",
  "zed",
  "idea",
  "webstorm",
  "gedit",
  "kate",
  "mate",
  "open",
  "xdg-open",
]);

export type OpenAnswerLinkResult =
  | { readonly ok: true; readonly command: string; readonly args: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/**
 * Open a resolved local answer reference in the preferred editor, preserving its line when present. A GUI
 * editor is started detached (a `--wait` flag is dropped, so the TUI never blocks on a window); a
 * terminal editor runs only through `suspendTerminal`.
 */
export async function openAnswerLink(
  link: AnswerLink,
  options: OpenAnswerLinkOptions = {},
): Promise<OpenAnswerLinkResult> {
  if (link.filePath === undefined)
    return { ok: false, reason: "only workspace file references can be opened in an editor" };
  const env = options.env ?? process.env;
  const editorCommand = firstNonBlank(
    options.editorCommand,
    env.OMEGA_EDITOR,
    env.VISUAL,
    env.EDITOR,
    "code -g",
  );
  const argv = splitEditorCommand(editorCommand);
  const command = argv.shift();
  if (command === undefined) return { ok: false, reason: "no editor command is configured" };
  if (GUI_EDITORS.has(editorExecutable(command))) {
    const args = editorArgs(
      command,
      argv.filter((arg) => arg !== "--wait" && arg !== "-w"),
      link,
    );
    const started = await (
      options.spawnDetached ?? ((file, fileArgs) => spawnDetached(file, fileArgs, { env }))
    )(command, args);
    return started.ok
      ? { ok: true, command, args }
      : { ok: false, reason: `${editorCommand}: ${started.reason}` };
  }
  if (options.suspendTerminal === undefined) {
    return {
      ok: false,
      reason: `${editorCommand} needs the terminal; set OMEGA_EDITOR to a GUI editor such as "code -g"`,
    };
  }
  const args = editorArgs(command, argv, link);
  const result = options.suspendTerminal(() => (options.spawn ?? defaultSpawn)(command, args));
  if (result === undefined) {
    return {
      ok: false,
      reason: `${editorCommand} runs in this terminal, so it opens only while Omega is idle — try again when the turn finishes`,
    };
  }
  if (result.error !== undefined)
    return { ok: false, reason: `${editorCommand}: ${result.error.message}` };
  const status = Object.hasOwn(result, "status") ? result.status : undefined;
  if (status !== undefined && status !== null && status !== 0) {
    return { ok: false, reason: `${editorCommand} exited with status ${status}` };
  }
  return { ok: true, command, args };
}

function firstNonBlank(...values: readonly (string | undefined)[]): string {
  return (
    values.find((value) => value !== undefined && value.trim().length > 0)?.trim() ?? "code -g"
  );
}

function editorExecutable(command: string): string {
  return path
    .basename(command)
    .toLowerCase()
    .replace(/\.(?:cmd|exe)$/u, "");
}

function editorArgs(
  command: string,
  configuredArgs: readonly string[],
  link: AnswerLink,
): string[] {
  const args = [...configuredArgs];
  const executable = editorExecutable(command);
  if (executable === "code" || executable === "code-insiders") {
    if (!args.includes("-g") && !args.includes("--goto")) args.push("-g");
    args.push(locationFor(link));
  } else if (
    (executable === "vi" || executable === "vim" || executable === "nvim") &&
    link.line !== undefined
  ) {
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

function defaultSpawn(command: string, args: readonly string[]): EditorRun {
  const result = spawnSync(command, [...args], { stdio: "inherit", shell: false });
  return {
    ...(result.error !== undefined ? { error: result.error } : {}),
    status: result.status,
  };
}
