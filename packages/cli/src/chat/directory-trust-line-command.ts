import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { CHAT_TRUST_COMMAND_PALETTE_ENTRY } from "./command-palette.js";
import { forgetProjectProviders, forgottenProvidersNote } from "../connect/project-provider-boundary.js"; import { forgetDirectoryTrustDecision, resolveGitRoot } from "./directory-trust.js";
import { runLineModeTrustCard } from "./directory-trust-line-card.js";
import { hasControlPromptTransport, withControlPrompt } from "./terminal-io.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

/**
 * Line mode's `/trust`: the start trust card, asked again in the session, and `/trust reset`, as the full-screen chat
 * answers them. A decision applies in the session before the next model turn (`applyDirectoryTrust`): the instruction
 * files the trust preview lists, the skill index and `load_skill` follow it, with no restart and the transcript kept.
 * Only a person at a terminal is asked; anywhere else the command names `omega permissions trust-directory`.
 */
export interface DirectoryTrustLineCommandInput {
  readonly io: ChatCommandIo;
  /** The session's coordinated control-prompt channel (`promptIo`). */
  readonly promptIo?: ChatCommandIo;
  readonly workspaceRoot: string;
  readonly isTty: boolean;
  readonly json: boolean;
  /** Rebuild what directory trust gates for this session; resolves with the lines that say what it loaded. */
  readonly applyDirectoryTrust?: () => Promise<readonly string[]>;
}

const NOT_AT_TERMINAL = "  /trust asks at a terminal. To trust this folder from a script, run `omega permissions trust-directory trusted` in it.\n";

export function createDirectoryTrustLineCommand<Ctx>(input: DirectoryTrustLineCommandInput): ChatSlashCommand<Ctx> {
  const env = input.io.env ?? process.env;
  return {
    name: "/trust",
    summary: CHAT_TRUST_COMMAND_PALETTE_ENTRY[1],
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const rawWords = line.trim().split(/\s+/u).slice(1);
      const jsonMode = input.json || rawWords.includes("--json");
      const words = rawWords.filter((w) => w !== "--json");
      if (words.length === 1 && words[0]!.toLowerCase() === "reset") {
        const result = forgetDirectoryTrustDecision({ workspaceRoot: input.workspaceRoot, env });
        const forgotten = forgetProjectProviders(input.workspaceRoot, env); // asked about again with the folder
        const message = (result.outcome === "forgotten"
          ? `Forgot the saved trust decision for this directory (it was ${result.decision}). This session stays ${result.session}; the next launch here asks again.`
          : result.outcome === "nothing-saved"
            ? forgotten.ids.length > 0 ? "No trust decision is saved for this directory; the next launch here asks." : "Nothing is saved for this directory, so there is nothing to forget; the next launch here asks."
            : `Not changed: ${result.reason}.`) + forgottenProvidersNote(forgotten);
        if (jsonMode) {
          writeOut(input.io, `${JSON.stringify({
            trust: {
              action: "reset",
              workspace: input.workspaceRoot,
              outcome: result.outcome,
              ...(result.outcome === "forgotten" ? { previousDecision: result.decision, session: result.session } : {}),
              ...(result.outcome === "refused" ? { reason: result.reason } : {}),
              ...(forgotten.ids.length > 0 ? { providers: { [forgotten.saved ? "forgotten" : "notForgotten"]: forgotten.ids } } : {}),
              message
            }
          })}\n`);
        } else {
          writeOut(input.io, `  ${message}\n`);
        }
        return;
      }
      if (words.length > 0) {
        if (jsonMode) {
          writeOut(input.io, `${JSON.stringify({
            commandError: {
              protocol: "omega-chat-command-error/v0",
              input: line.trim(),
              token: "/trust",
              reason: "unexpected-arguments",
              args: words.join(" "),
              valid: ["reset", "--json"],
              examples: ["/trust", "/trust reset"]
            }
          })}\n`);
        } else {
          writeOut(input.io, "  usage: /trust | /trust reset\n");
        }
        return;
      }
      const promptIo = input.promptIo;
      if (jsonMode || !input.isTty || promptIo === undefined || !hasControlPromptTransport(promptIo)) {
        if (jsonMode) {
          writeOut(input.io, `${JSON.stringify({
            trust: {
              action: "prompt",
              workspace: input.workspaceRoot,
              interactive: false,
              status: "terminal-required",
              message: NOT_AT_TERMINAL.trim(),
              next: "omega permissions trust-directory trusted"
            }
          })}\n`);
        } else {
          writeOut(input.io, NOT_AT_TERMINAL);
        }
        return;
      }
      const gitRoot = resolveGitRoot(input.workspaceRoot);
      const write = (text: string): void => writeOut(promptIo, text); // the trust card is an approval prompt, so it never passes the receipt filter
      const decision = await withControlPrompt(promptIo, {}, (session) =>
        runLineModeTrustCard({
          workspaceRoot: input.workspaceRoot,
          env,
          ...(gitRoot !== undefined ? { gitRoot } : {}),
          write,
          readAnswer: async (question) => {
            try {
              return await session.readLine(() => write(question));
            } catch {
              return undefined;
            }
          }
        })
      );
      if (decision === undefined || input.applyDirectoryTrust === undefined) return;
      for (const applied of await input.applyDirectoryTrust()) write(`  ${applied}\n`);
    }
  };
}
