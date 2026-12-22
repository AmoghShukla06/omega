import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * I6 — Ctrl-V clipboard read for the TUI composer. Text inserts at the cursor; an IMAGE on the
 * clipboard is written to a temp file and inserted as an `@path` mention, which the submit path
 * already attaches as a real file (I4's `resolveFileMentions`) — so a screenshot genuinely reaches
 * the model, not just a label. Image capture uses `pngpaste` when installed (the standard macOS
 * clipboard-image CLI); without it we fall back to text-only.
 *
 * ASYNCHRONOUS, AND BOUNDED. This runs on the keypress path. It used `spawnSync`, so a pasteboard
 * owner that hung (a stuck app holding the clipboard) blocked the Node event loop outright: no
 * repaint, no input, no streaming, with no way out but killing the process. Every helper now runs
 * through `execFile` under {@link CLIPBOARD_READ_TIMEOUT_MS}; a slow clipboard costs one empty paste.
 *
 * Linux reads the clipboard through whichever of `wl-paste` (Wayland), `xclip` or `xsel` is installed,
 * in that order. Windows uses PowerShell's built-in `Get-Clipboard`, so the TUI also works in native
 * Windows consoles that do not emit bracketed paste sequences.
 */
export type TuiClipboardContent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly path: string }
  | { readonly kind: "empty"; readonly reason?: "ssh_remote_clipboard" };

/** Sync readers remain valid (tests, embedders); the real reader resolves asynchronously. */
export type TuiClipboardReader = () => TuiClipboardContent | Promise<TuiClipboardContent>;

/** How long one clipboard helper may run before the paste gives up (ms). */
export const CLIPBOARD_READ_TIMEOUT_MS = 1_500;

const WINDOWS_CLIPBOARD_COMMAND =
  "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw))))";

/** The outcome of running one clipboard helper. */
export interface ClipboardCommandResult {
  readonly ok: boolean;
  readonly stdout: string;
}

/** Runs `command args` without a shell, bounded by `timeoutMs`; never rejects. */
export type ClipboardCommandRunner = (command: string, args: readonly string[], timeoutMs: number) => Promise<ClipboardCommandResult>;

/** Injectable process/IO seams so tests never touch the real clipboard. */
export interface ReadSystemClipboardDeps {
  readonly run?: ClipboardCommandRunner;
  readonly imageTargetPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

const runClipboardCommand: ClipboardCommandRunner = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    try {
      execFile(command, [...args], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
        resolve({ ok: error === null, stdout: typeof stdout === "string" ? stdout : "" });
      });
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });

/** The text-clipboard helpers to try, in order, for this platform. */
export function clipboardTextCommands(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): readonly (readonly [string, readonly string[]])[] {
  if (platform === "darwin") {
    return [["pbpaste", []]];
  }
  if (platform === "win32") {
    return [["powershell", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CLIPBOARD_COMMAND]]];
  }
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    const wayland = typeof env.WAYLAND_DISPLAY === "string" && env.WAYLAND_DISPLAY.length > 0
      ? [["wl-paste", ["--no-newline"]] as const]
      : [];
    return [...wayland, ["xclip", ["-selection", "clipboard", "-o"]], ["xsel", ["--clipboard", "--output"]]];
  }
  return [];
}

export async function readSystemClipboard(deps: ReadSystemClipboardDeps = {}): Promise<TuiClipboardContent> {
  const run = deps.run ?? runClipboardCommand;
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  // SSH exposes the remote host's clipboard tools, not the person's local clipboard. Do not read it
  // silently: the terminal's own paste path remains the reliable way to paste from the local machine.
  if ((env.SSH_CONNECTION?.length ?? 0) > 0 || (env.SSH_TTY?.length ?? 0) > 0) {
    return { kind: "empty", reason: "ssh_remote_clipboard" };
  }
  // Image first: a copied screenshot usually ALSO carries a text placeholder; the image is the intent.
  if (platform === "darwin") {
    const target = deps.imageTargetPath ?? join(tmpdir(), `omega-paste-${randomUUID()}.png`);
    const image = await run("pngpaste", [target], CLIPBOARD_READ_TIMEOUT_MS);
    if (image.ok) {
      return { kind: "image", path: target };
    }
  }
  for (const [command, args] of clipboardTextCommands(platform, deps.env ?? process.env)) {
    const text = await run(command, args, CLIPBOARD_READ_TIMEOUT_MS);
    if (text.ok) {
      const clipboardText = platform === "win32"
        ? Buffer.from(text.stdout.trim(), "base64").toString("utf8")
        : text.stdout;
      return clipboardText.length > 0 ? { kind: "text", text: clipboardText } : { kind: "empty" };
    }
  }
  return { kind: "empty" };
}
