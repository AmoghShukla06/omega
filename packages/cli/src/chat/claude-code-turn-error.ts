/**
 * The Omega-authored first words of a failed claude-code turn (claude-code-backend.ts). The turn-error
 * classifier reads them so the card keeps the backend's own fix instead of generic provider advice.
 * It imports nothing, so the classifier can read it without loading the backend.
 */

/** Claude Code reported it is not signed in (or its key was rejected). */
export const CLAUDE_CODE_AUTH_FAILED_PREFIX = "Claude Code authentication failed";
/** Claude Code exited (with an error, a code, or no response) before giving an answer. */
export const CLAUDE_CODE_EXITED_PREFIX = "Claude Code exited";
/** Claude Code was killed by a signal before giving an answer. */
export const CLAUDE_CODE_SIGNALLED_PREFIX = "Claude Code terminated by signal";

export type ClaudeCodeTurnFailure = "auth" | "exited";

/** True when `text` opens with `prefix`, directly or after a wrapper's `...: ` label. */
function leadsWith(text: string, prefix: string): boolean {
  return text.startsWith(prefix) || text.includes(`: ${prefix}`);
}

/** Which claude-code failure `message` is, or undefined when it is not one of the backend's own. */
export function claudeCodeTurnFailure(message: string): ClaudeCodeTurnFailure | undefined {
  const text = message.trimStart();
  if (leadsWith(text, CLAUDE_CODE_AUTH_FAILED_PREFIX)) return "auth";
  if (leadsWith(text, CLAUDE_CODE_EXITED_PREFIX) || leadsWith(text, CLAUDE_CODE_SIGNALLED_PREFIX))
    return "exited";
  return undefined;
}
