import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/** Protocols that can paint a local image without changing the surrounding transcript text. */
export type TerminalImageProtocol = "kitty" | "iterm2" | "sixel";

export interface TerminalImageEnvironment {
  readonly TERM?: string;
  readonly TERM_PROGRAM?: string;
  readonly KITTY_WINDOW_ID?: string;
  readonly TMUX?: string;
  readonly STY?: string;
  readonly SSH_CONNECTION?: string;
  readonly SSH_TTY?: string;
  readonly OMEGA_TUI_IMAGES?: string;
}

const ESC = "\u001b";
const BEL = "\u0007";
const ST = `${ESC}\\`;
const KITTY_CHUNK = 4096;
const IMAGE_WIDTH_CELLS = 64;
const IMAGE_HEIGHT_CELLS = 16;

/**
 * Decide whether graphics are safe for this process's output terminal.
 *
 * Graphics are opt-in through wrappers: tmux/screen and SSH stay text-only unless the
 * operator explicitly sets OMEGA_TUI_IMAGES=on. `off` is always authoritative, which
 * gives users a reliable escape hatch when a terminal claims support but paints badly.
 */
export function detectTerminalImageProtocol(
  env: TerminalImageEnvironment = process.env,
): TerminalImageProtocol | undefined {
  const setting = env.OMEGA_TUI_IMAGES?.trim().toLowerCase();
  if (setting === "off" || setting === "false" || setting === "0") return undefined;

  const forced = setting === "on" || setting === "true" || setting === "1";
  const wrapped =
    env.TMUX !== undefined ||
    env.STY !== undefined ||
    env.SSH_CONNECTION !== undefined ||
    env.SSH_TTY !== undefined;
  if (wrapped && !forced) return undefined;

  const term = env.TERM?.toLowerCase() ?? "";
  const program = env.TERM_PROGRAM?.toLowerCase() ?? "";
  if (
    forced &&
    (env.KITTY_WINDOW_ID !== undefined ||
      program === "kitty" ||
      program === "ghostty" ||
      program === "wezterm")
  ) {
    return "kitty";
  }
  if (
    env.KITTY_WINDOW_ID !== undefined ||
    program === "kitty" ||
    program === "ghostty" ||
    program === "wezterm"
  ) {
    return "kitty";
  }
  if (program === "iterm.app" || program === "iterm2") return "iterm2";
  // Sixel terminals are detected so a future encoder can be added without changing
  // policy. We intentionally keep the text fallback until bytes can be encoded safely.
  if (term.includes("sixel") || term.includes("mlterm")) return "sixel";
  return undefined;
}

function localImagePath(source: string): string | undefined {
  if (/^(?:https?|data):/iu.test(source)) return undefined;
  if (source.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(source).pathname);
    } catch {
      return undefined;
    }
  }
  return path.resolve(source);
}

function isSupportedImage(bytes: Buffer): boolean {
  return (
    (bytes.length >= 8 &&
      bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
    (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) ||
    (bytes.length >= 6 &&
      (bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
        bytes.subarray(0, 6).toString("ascii") === "GIF89a")) ||
    (bytes.length >= 12 &&
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP")
  );
}

function imageBytes(source: string): { readonly bytes: Buffer; readonly size: number } | undefined {
  const filePath = localImagePath(source);
  if (filePath === undefined) return undefined;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size <= 0 || stats.size > 4_500_000) return undefined;
    const bytes = readFileSync(filePath);
    return isSupportedImage(bytes) ? { bytes, size: stats.size } : undefined;
  } catch {
    return undefined;
  }
}

function encodeKitty(bytes: Buffer): string {
  const payload = bytes.toString("base64");
  const chunks: string[] = [];
  for (let offset = 0; offset < payload.length; offset += KITTY_CHUNK) {
    chunks.push(payload.slice(offset, offset + KITTY_CHUNK));
  }
  return chunks
    .map((chunk, index) => {
      const first = index === 0;
      const last = index === chunks.length - 1;
      const params = first
        ? `a=T,f=100,c=${IMAGE_WIDTH_CELLS},r=${IMAGE_HEIGHT_CELLS},m=${last ? 0 : 1}`
        : `m=${last ? 0 : 1}`;
      return `${ESC}_G${params};${chunk}${ST}`;
    })
    .join("");
}

function encodeIterm(bytes: Buffer): string {
  return `${ESC}]1337;File=inline=1;preserveAspectRatio=1;width=60%;height=16;${bytes.toString("base64")}${BEL}`;
}

/** Render a local image as a terminal graphics escape, or return undefined for text fallback. */
export function renderTerminalImage(
  source: string,
  env: TerminalImageEnvironment = process.env,
): string | undefined {
  const protocol = detectTerminalImageProtocol(env);
  if (protocol === undefined || protocol === "sixel") return undefined;
  const image = imageBytes(source);
  if (image === undefined) return undefined;
  return protocol === "kitty" ? encodeKitty(image.bytes) : encodeIterm(image.bytes);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

/** Plain-text fallback that remains useful in dumb terminals and failed image reads. */
export function formatTerminalImageFallback(alt: string, source: string): string {
  const image = imageBytes(source);
  const size = image === undefined ? "unavailable" : formatBytes(image.size);
  return `[image: ${alt || "untitled"} · ${source} · ${size}]`;
}
