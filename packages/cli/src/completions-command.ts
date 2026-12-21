/**
 * W4-10 — `omega completions <bash|zsh|fish>` prints a shell completion script; `omega completions
 * install` documents where to load it. ONE concern: the command surface for shell completions. The
 * scripts themselves are generated from the declarative registry in `completions-templates.ts` (so
 * they cannot drift from the real command set — a companion test enforces it).
 *
 * `--continue=<title>` completion is dynamic: the generated scripts call `omega completions __continue`,
 * the hidden helper here, which lists recent session TITLES for the current workspace from the
 * per-session store (session-store-v2 index) via the same `chatSessionSummaries` the `/resume`
 * picker uses. The helper prints one title per line and stays silent on any error (a completion
 * hook must never emit noise onto the command line).
 */
import path from "node:path";
import type { DurableRunStore } from "@omega/core";
import { chatSessionSummaries, peekChatSessions } from "./chat/session-controls.js";
import { resolveChatUserId, resolveProjectId } from "./chat/agent-runtime.js";
import {
  COMPLETION_SHELLS,
  continueCompletionValues,
  generateCompletionScript,
  isCompletionShell,
  type CompletionShell
} from "./completions-templates.js";

export interface CompletionsCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  /** Injected for tests; defaults to the workspace per-session store (session-store-v2). */
  readonly sessionStore?: DurableRunStore;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

/** Human copy: how to load each shell's script so completion survives new terminals. */
export function completionInstallInstructions(shell?: CompletionShell): string {
  const blocks: Record<CompletionShell, string> = {
    bash: [
      "bash:",
      "  # add to ~/.bashrc (needs bash-completion for the nicest behavior):",
      "  echo 'source <(omega completions bash)' >> ~/.bashrc",
      "  # or write a file bash-completion auto-loads:",
      "  omega completions bash > ~/.local/share/bash-completion/completions/omega"
    ].join("\n"),
    zsh: [
      "zsh:",
      "  # write into a directory on your $fpath, then restart the shell:",
      "  omega completions zsh > \"${fpath[1]}/_omega\"",
      "  # or source it directly from ~/.zshrc:",
      "  echo 'source <(omega completions zsh)' >> ~/.zshrc"
    ].join("\n"),
    fish: [
      "fish:",
      "  omega completions fish > ~/.config/fish/completions/omega.fish"
    ].join("\n")
  };
  const chosen = shell !== undefined ? [blocks[shell]] : COMPLETION_SHELLS.map((s) => blocks[s]);
  return [
    "Install omega shell completions (tab-complete commands, subcommands, flags, and --continue=",
    "session titles):",
    "",
    ...chosen.flatMap((block) => [block, ""]),
    "Then open a new shell (or source the file) and press <Tab> after `omega`."
  ].join("\n") + "\n";
}

function usage(): string {
  return [
    "omega completions <bash|zsh|fish>   print a completion script for your shell",
    "omega completions install [shell]   how to load it (all shells, or one)",
    "",
    "Example: omega completions zsh > \"${fpath[1]}/_omega\"",
    "Run `omega completions install` for per-shell instructions."
  ].join("\n") + "\n";
}

/** Recent session titles for `--continue`, resolved from the per-session store. Silent on error. */
async function printContinueValues(args: readonly string[], out: Pick<NodeJS.WriteStream, "write">, io: CompletionsCommandIo): Promise<number> {
  try {
    const workspaceRoot = path.resolve(valueAfter(args, "--workspace") ?? process.cwd());
    // Read-only: a TAB press must never create or migrate a session store in the folder it is pressed in.
    const records = io.sessionStore !== undefined ? await io.sessionStore.list() : await peekChatSessions(args, workspaceRoot);
    const projectId = resolveProjectId(args, workspaceRoot);
    const summaries = chatSessionSummaries(records, projectId, "", resolveChatUserId(args));
    const values = continueCompletionValues(summaries.map((s) => s.title));
    if (values.length > 0) {
      out.write(values.join("\n") + "\n");
    }
  } catch {
    // A completion hook must stay silent — swallow store/parse errors and offer nothing.
  }
  return 0;
}

export async function completionsCommand(
  args: readonly string[],
  io: CompletionsCommandIo = {}
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const sub = args[0];

  if (sub === "__continue") {
    return printContinueValues(args, out, io);
  }

  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    out.write(usage());
    return 0;
  }

  if (sub === "install") {
    const shell = args[1];
    if (shell !== undefined && !isCompletionShell(shell)) {
      err.write(`Unknown shell: ${maskEchoedValue(shell)}. Supported: ${COMPLETION_SHELLS.join(", ")}.\n`);
      return 2;
    }
    out.write(completionInstallInstructions(isCompletionShell(shell ?? "") ? (shell as CompletionShell) : undefined));
    return 0;
  }

  if (isCompletionShell(sub)) {
    out.write(generateCompletionScript(sub));
    return 0;
  }

  err.write(`Unknown shell: ${maskEchoedValue(sub)}. Supported: ${COMPLETION_SHELLS.join(", ")}.\n` +
    `Try: omega completions ${COMPLETION_SHELLS.join(" | omega completions ")}\n`);
  return 2;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedValue } from "./environment-variable-name.js";
