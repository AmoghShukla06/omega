import type { ChatCommandIo } from "../types.js";
import { safeTuiError, safeTuiText } from "./error-safety.js";
import { formatBackendSlashSilentReceipt } from "./slash-failure-copy.js";

/**
 * Bridge a backend slash command into the TUI by running it through the REAL chat machinery: we invoke
 * the existing `chatCommand` entry with a scripted stdin (`<command>`, then `/exit`) and a stdout-capturing
 * io. That dispatches the command through the actual `slashRegistry` — every one of the ~250 commands,
 * zero reimplementation — and we return its human output to render in the transcript.
 *
 * This is the safe, isolated bridge (no edits to the hot chat loop, no rebuild of the 71-field slash
 * composition). It runs a fresh command-only session per call against the `echo` backend (slash commands
 * are command-only — they need no model), so it is real but read-only-leaning; session-stateful parity
 * (so `/model` etc. affect live replies) is the later shared-session step.
 */

export interface BackendSlashOptions {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Injectable for tests; defaults to the real `chatCommand`. */
  readonly run?: (args: readonly string[], io: ChatCommandIo) => Promise<number>;
  /**
   * Upper bound on one bridged command. Each call boots a full command-only `chatCommand` (tool
   * runtime + every configured MCP server); with no bound, one MCP server that never answers made
   * the command vanish — no output, no error, nothing to retry. Default {@link BACKEND_SLASH_TIMEOUT_MS}.
   */
  readonly timeoutMs?: number;
  /** Called once when the command has not answered after `slowAfterMs`, so the caller can say it is working. */
  readonly onSlow?: () => void;
  readonly slowAfterMs?: number;
  /**
   * The time-out cannot cancel the command: `chatCommand` takes no abort signal, so a timed-out
   * `/login` key write or `/import` can still finish. When it does, its answer is handed here — the
   * user was told it may yet finish, and must see whether it did.
   */
  readonly onLateResult?: (output: string) => void;
  /** Optional abort signal so Ctrl-C / Esc / stop cancels waiting on an offline bridged command. */
  readonly signal?: AbortSignal;
}

/** A bridged command that has not answered by now gets an honest time-out instead of silence. */
export const BACKEND_SLASH_TIMEOUT_MS = 60_000;
/** After this long without an answer the caller is told the command is still running. */
export const BACKEND_SLASH_SLOW_AFTER_MS = 1_500;

/**
 * After a FAILED startup every slash runs through this offline bridge (an `echo` session). A few
 * commands would answer from that healthy stand-in and contradict the failure card: `/retry-start`
 * said "Startup already succeeded — nothing to retry" directly under "this session never started".
 * Those get the truth instead; everything else (the recovery commands: /doctor, /status, /help …)
 * still runs offline. Returns the refusal line, or undefined when the command may run.
 */
/** Commands that mutate live session state or spawn subprocesses and must never run in a throwaway offline bridge. */
const OFFLINE_MUTATING_OR_EXEC_SLASHES: ReadonlySet<string> = new Set([
  "/model", "/models", "/mode", "/browser", "/add", "/approve", "/add-dir",
  "/goal", "/agent", "/agents", "/run", "/test", "/lint", "/git", "/effort",
  "/think", "/fast", "/plan", "/btw", "/delegate", "/compact", "/rewind",
  "/undo", "/redo", "/fork", "/verify", "/review", "/commit", "/branch",
  "/permissions", "/pin", "/unpin", "/schedule", "/bg", "/cancel-task", "/merge-task"
]);

export function offlineSlashRefusal(command: string): string | undefined {
  const token = command.trim().split(/\s+/, 1)[0]?.toLowerCase();
  if (token !== undefined && OFFLINE_MUTATING_OR_EXEC_SLASHES.has(token)) {
    return `${token} requires an active session, and this session never started — no changes were applied. Fix the backend below, then restart omega chat (or run /login first).`;
  }
  return undefined;
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) {
    yield line;
  }
}

/** Lines emitted by the line-based welcome/chrome that should not appear in the TUI transcript. */
function isChromeLine(line: string): boolean {
  const t = line.trim();
  if (t.length === 0) {
    return false;
  }
  return (
    t.startsWith("▌ omega") ||
    t.startsWith("Your terminal agent for") ||
    t === "What do you want to build?" ||
    t.startsWith("▸ ") ||
    t.startsWith("⏎ send") ||
    t.startsWith("first time here?") ||
    t.startsWith("session ") && t.includes(" ended (") ||
    t.startsWith("session ") && (t.endsWith("· resume later with /resume") || t.endsWith("· not saved")) ||
    t.startsWith("This chat will not be saved") ||
    t.startsWith("status: turn=")
  );
}

/** Strip the welcome/chrome so only the command's own output remains. */
function cleanCapturedOutput(raw: string): string {
  const lines = raw.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  const kept = lines.filter((line) => !isChromeLine(line));
  // Collapse leading/trailing blank runs.
  return kept.join("\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "");
}

export async function dispatchBackendSlashCommand(
  command: string,
  options: BackendSlashOptions
): Promise<string> {
  const run = options.run ?? (async (args, io) => {
    const { chatCommand } = await import("../../chat-command.js");
    return chatCommand(args, io);
  });
  const buffer: string[] = [];
  const io: ChatCommandIo = {
    stdout: { write: (value: string) => { buffer.push(value); return true; } },
    stdin: scriptedLines([command, "/exit"]),
    isTty: false,
    workspace: options.workspaceRoot,
    ...(options.env !== undefined ? { env: options.env } : {})
  };
  const timeoutMs = options.timeoutMs ?? BACKEND_SLASH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  if (options.onSlow !== undefined) {
    const onSlow = options.onSlow;
    slowTimer = setTimeout(() => { onSlow(); }, options.slowAfterMs ?? BACKEND_SLASH_SLOW_AFTER_MS);
    slowTimer.unref?.();
  }
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });
  let onAbort: (() => void) | undefined;
  const aborted = options.signal !== undefined
    ? new Promise<"aborted">((resolve) => {
        if (options.signal!.aborted) {
          resolve("aborted");
          return;
        }
        onAbort = () => resolve("aborted");
        options.signal!.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  // X-6 (a) — never render a bare "(no output)": it looked identical whether the command ran quietly
  // or was never a command at all.
  const rendered = (): string => {
    const cleaned = cleanCapturedOutput(buffer.join(""));
    return cleaned.length > 0 ? safeTuiText(cleaned) : formatBackendSlashSilentReceipt(command);
  };
  try {
    // `echo` backend: slash commands are command-only, so no real model is needed and it stays offline.
    const running = run(["--backend", "echo"], io);
    const outcome = await Promise.race(aborted !== undefined ? [running, timedOut, aborted] : [running, timedOut]);
    if (outcome === "aborted") {
      running.catch(() => {});
      const token = command.trim().split(/\s+/, 1)[0] ?? "the command";
      return `${safeTuiText(token)} cancelled.`;
    }
    if (outcome === "timeout") {
      const onLate = options.onLateResult;
      if (onLate !== undefined) {
        void running.then(
          () => onLate(rendered()),
          () => onLate(safeTuiError("TUI-BRIDGE-001", "The backend command"))
        );
      } else {
        running.catch(() => {}); // settled after the answer was given; nothing left to tell
      }
      const token = command.trim().split(/\s+/, 1)[0] ?? "the command";
      // Honest about what a time-out is here: it stops the WAIT, not the command.
      return `${safeTuiText(token)} hasn't answered after ${Math.round(timeoutMs / 1000)} s [TUI-BRIDGE-003] — it is still running in the background and may yet finish${onLate !== undefined ? " (its answer appears here if it does)" : ""}. A configured MCP server or tool may be hanging at start: check /mcp list, or restart after fixing the backend.`;
    }
  } catch {
    return safeTuiError("TUI-BRIDGE-001", "The backend command");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (slowTimer !== undefined) clearTimeout(slowTimer);
    if (onAbort !== undefined && options.signal !== undefined) {
      options.signal.removeEventListener("abort", onAbort);
    }
  }
  return rendered();
}
