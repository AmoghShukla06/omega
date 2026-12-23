import { writeFile as writeFileToDisk } from "node:fs/promises";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * I6 — Ctrl-V clipboard read for the TUI composer. Text inserts at the cursor; an IMAGE on the
 * clipboard is written to a temp file and inserted as an `@path` mention, which the submit path
 * already attaches as a real file (I4's `resolveFileMentions`) — so a screenshot genuinely reaches
 * the model, not just a label.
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
export type TuiClipboardEmptyReason = "missing-pngpaste" | "unavailable" | "ssh_remote_clipboard";

export type TuiClipboardContent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly path: string }
  | { readonly kind: "empty"; readonly reason?: TuiClipboardEmptyReason };

/** Sync readers remain valid (tests, embedders); the real reader resolves asynchronously. */
export type TuiClipboardReader = () => TuiClipboardContent | Promise<TuiClipboardContent>;

/** How long one clipboard helper may run before the paste gives up (ms). */
export const CLIPBOARD_READ_TIMEOUT_MS = 1_500;

const WINDOWS_CLIPBOARD_COMMAND =
  "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw))))";

/** The outcome of running one clipboard helper. Binary clipboard output is kept as a Buffer. */
export interface ClipboardCommandResult {
  readonly ok: boolean;
  readonly stdout: string | Buffer;
  readonly errorCode?: string | number;
}

/** Runs `command args` without a shell, bounded by `timeoutMs`; never rejects. */
export type ClipboardCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ClipboardCommandResult>;

/** Injectable process/IO seams so tests never touch the real clipboard. */
export interface ReadSystemClipboardDeps {
  readonly run?: ClipboardCommandRunner;
  readonly imageTargetPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly writeFile?: (path: string, data: Uint8Array) => Promise<void>;
}

const runClipboardCommand: ClipboardCommandRunner = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    try {
      execFile(
        command,
        [...args],
        { encoding: null, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (error, stdout) => {
          const code = error !== null && typeof error === "object" && "code" in error
            ? (error as { code?: unknown }).code
            : undefined;
          resolve({
            ok: error === null,
            stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
            ...(typeof code === "string" || typeof code === "number" ? { errorCode: code } : {})
          });
        },
      );
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });

function outputText(result: ClipboardCommandResult): string {
  return typeof result.stdout === "string" ? result.stdout : result.stdout.toString("utf8");
}

function outputBytes(result: ClipboardCommandResult): Uint8Array {
  return typeof result.stdout === "string" ? Buffer.from(result.stdout, "binary") : result.stdout;
}

function isMissingCommand(result: ClipboardCommandResult): boolean {
  return result.errorCode === "ENOENT";
}

function includesPngMimeTypes(output: string): boolean {
  return output.split(/\r?\n/u).some((type) => type.trim().toLowerCase() === "image/png");
}

async function saveImage(
  target: string,
  result: ClipboardCommandResult,
  writeFile: (path: string, data: Uint8Array) => Promise<void>,
): Promise<boolean> {
  if (!result.ok || typeof result.stdout === "string") return false;
  const bytes = outputBytes(result);
  if (bytes.length === 0) return false;
  try {
    await writeFile(target, bytes);
    return true;
  } catch {
    return false;
  }
}

/** The text-clipboard helpers to try, in order, for this platform. */
export function clipboardTextCommands(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): readonly (readonly [string, readonly string[]])[] {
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

const macOsImageReader = (target: string): readonly [string, readonly string[]] => [
  "osascript",
  [
    "-l",
    "JavaScript",
    "-e",
    `ObjC.import("AppKit");\nObjC.import("Foundation");\nconst target = ${JSON.stringify(target)};\nconst pasteboard = $.NSPasteboard.generalPasteboard;\nlet data = null;\nfor (const type of ["public.png", "public.tiff"]) {\n  const candidate = pasteboard.dataForType(type);\n  if (candidate !== null && candidate !== undefined) { data = candidate; break; }\n}\nif (data === null) throw new Error("No image on clipboard");\nconst bitmap = $.NSBitmapImageRep.alloc.initWithData(data);\nconst png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, null);\nif (png === null || !png.writeToFileAtomically(target, true)) throw new Error("Could not save clipboard image");`,
  ],
];

const windowsImageScript =
  "$ErrorActionPreference='Stop'; "
  + "$image=Get-Clipboard -Format Image; "
  + "if($null -eq $image){exit 2}; "
  + "$stream=New-Object System.IO.MemoryStream; "
  + "try{$image.Save($stream,[System.Drawing.Imaging.ImageFormat]::Png); "
  + "$bytes=$stream.ToArray(); [Console]::OpenStandardOutput().Write($bytes,0,[int]$bytes.Length)} "
  + "finally{$stream.Dispose();$image.Dispose()}";

const windowsImageReader = (command: string): readonly [string, readonly string[]] => [
  command,
  ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsImageScript],
];

function isWsl(env: NodeJS.ProcessEnv): boolean {
  return typeof env.WSL_INTEROP === "string" || typeof env.WSL_DISTRO_NAME === "string";
}

async function readLinuxImage(
  run: ClipboardCommandRunner,
  target: string,
  env: NodeJS.ProcessEnv,
  writeFile: (path: string, data: Uint8Array) => Promise<void>,
): Promise<TuiClipboardContent | undefined> {
  if (typeof env.WAYLAND_DISPLAY === "string" && env.WAYLAND_DISPLAY.length > 0) {
    const types = await run("wl-paste", ["--list-types"], CLIPBOARD_READ_TIMEOUT_MS);
    if (types.ok && includesPngMimeTypes(outputText(types))) {
      const image = await run("wl-paste", ["--no-newline", "--type", "image/png"], CLIPBOARD_READ_TIMEOUT_MS);
      if (await saveImage(target, image, writeFile)) return { kind: "image", path: target };
    }
  }

  const xclipTypes = await run("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"], CLIPBOARD_READ_TIMEOUT_MS);
  if (xclipTypes.ok && includesPngMimeTypes(outputText(xclipTypes))) {
    const image = await run("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"], CLIPBOARD_READ_TIMEOUT_MS);
    if (await saveImage(target, image, writeFile)) return { kind: "image", path: target };
  }

  return undefined;
}

export function clipboardEmptyMessage(content: TuiClipboardContent): string {
  if (content.kind !== "empty") return "nothing to paste (the clipboard is empty or unreadable here)";
  if (content.reason === "missing-pngpaste") {
    return "pngpaste is not installed; install it or use @<path> to attach an image";
  }
  if (content.reason === "ssh_remote_clipboard") {
    return "remote clipboard is unavailable; use your terminal's paste";
  }
  if (content.reason === "unavailable") {
    return "no system clipboard is available in this session; use @<path> for a remote image";
  }
  return "nothing to paste (the clipboard is empty or unreadable here)";
}

export async function readSystemClipboard(deps: ReadSystemClipboardDeps = {}): Promise<TuiClipboardContent> {
  const run = deps.run ?? runClipboardCommand;
  const writeFile = deps.writeFile ?? (async (path, data) => { await writeFileToDisk(path, data); });
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  // SSH exposes the remote host's clipboard tools, not the person's local clipboard. Do not read it
  // silently: the terminal's own paste path remains the reliable way to paste from the local machine.
  if ((env.SSH_CONNECTION?.length ?? 0) > 0 || (env.SSH_TTY?.length ?? 0) > 0) {
    return { kind: "empty", reason: "ssh_remote_clipboard" };
  }
  const target = deps.imageTargetPath ?? join(tmpdir(), `omega-paste-${randomUUID()}.png`);
  let missingImageHelper = false;
  let textHelperAvailable = false;

  // Image first: a copied screenshot usually ALSO carries a text placeholder; the image is the intent.
  if (platform === "darwin") {
    const pngpaste = await run("pngpaste", [target], CLIPBOARD_READ_TIMEOUT_MS);
    missingImageHelper ||= isMissingCommand(pngpaste);
    if (pngpaste.ok) return { kind: "image", path: target };

    const [osascript, args] = macOsImageReader(target);
    const image = await run(osascript, args, CLIPBOARD_READ_TIMEOUT_MS);
    if (image.ok) return { kind: "image", path: target };
  } else if (platform === "win32" || (platform === "linux" && isWsl(env))) {
    for (const command of ["powershell.exe", "pwsh"] as const) {
      const image = await run(...windowsImageReader(command), CLIPBOARD_READ_TIMEOUT_MS);
      if (await saveImage(target, image, writeFile)) return { kind: "image", path: target };
      if (!isMissingCommand(image)) break;
    }
  } else if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    const linuxImage = await readLinuxImage(run, target, env, writeFile);
    if (linuxImage !== undefined) return linuxImage;
  }

  for (const [command, args] of clipboardTextCommands(platform, env)) {
    const text = await run(command, args, CLIPBOARD_READ_TIMEOUT_MS);
    textHelperAvailable ||= !isMissingCommand(text);
    if (text.ok) {
      const output = outputText(text);
      const clipboardText = platform === "win32"
        ? Buffer.from(output.trim(), "base64").toString("utf8")
        : output;
      return clipboardText.length > 0
        ? { kind: "text", text: clipboardText }
        : missingImageHelper
          ? { kind: "empty", reason: "missing-pngpaste" }
          : { kind: "empty" };
    }
  }

  if (missingImageHelper) return { kind: "empty", reason: "missing-pngpaste" };
  const hasUnixClipboardDisplay = typeof env.WAYLAND_DISPLAY === "string" && env.WAYLAND_DISPLAY.length > 0
    || typeof env.DISPLAY === "string" && env.DISPLAY.length > 0;
  return textHelperAvailable || platform === "darwin" || (platform === "linux" && hasUnixClipboardDisplay)
    ? { kind: "empty" }
    : { kind: "empty", reason: "unavailable" };
}
