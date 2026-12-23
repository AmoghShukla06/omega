/** The claude-code subscription route can chat but cannot run tools or edit the local workspace. */
import { CLAUDE_CODE_BACKEND } from "./claude-code-backend.js";

/** True for the bare backend id and the model-qualified provider ids emitted by the live controller. */
export function isClaudeCodeRoute(providerId: string | undefined): boolean {
  return (
    providerId === CLAUDE_CODE_BACKEND || providerId?.startsWith(`${CLAUDE_CODE_BACKEND}:`) === true
  );
}

/** Shown when a session switches to claude-code after its one-time welcome box was already rendered. */
export const CLAUDE_CODE_CHAT_ONLY_NOTE =
  "Claude Code (your subscription) is chat only here: it can't run tools or read and edit files in this folder. " +
  'For a task with tools, run: omega code-worker chat --provider claude-code --task "<the task>"';
