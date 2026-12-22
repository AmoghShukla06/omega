/** A memory command never ends a chat: what keeps it from the memory file is the command's answer. */
import { maskCaughtErrorText } from "../environment-variable-name.js";
import { memoryFileProblem, type MemoryFileProblem } from "../memory-file-problem.js";
import { TRANSPARENCY_COMMANDS } from "./memory-transparency-surface.js";
import { reducedDirectoryRunStop } from "./reduced-run-stop.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
const tokenOf = (line: string): string => (line.trim().split(/\s+/u, 1)[0] ?? "").toLowerCase();
interface CommandProblem {
  readonly reason: MemoryFileProblem["reason"] | "failed";
  readonly text: string;
}
/** What line mode says about a memory command that failed for another reason, such as a dream that is not there. */
function memoryCommandFailure(error: unknown, line: string): CommandProblem | undefined {
  const token = tokenOf(line);
  if (token !== "/dream" && !TRANSPARENCY_COMMANDS.has(token)) return undefined;
  // A stop of a nested run ends the chat on purpose, and a cancel is not a failure.
  if (reducedDirectoryRunStop(error) !== undefined) return undefined;
  if (error instanceof Error && error.name === "AbortError") return undefined;
  // The message of a JSON syntax error quotes the file.
  if (error instanceof SyntaxError)
    return { reason: "failed", text: "The memory file is damaged: it is not valid JSON." };
  const message = error instanceof Error ? error.message : String(error);
  return { reason: "failed", text: maskCaughtErrorText(error, `it did not finish. ${message}`) };
}
/**
 * Answers a slash command that failed on the memory file with the reason, in line mode (`endsChat`) also a memory command that failed for any other;
 * false when the caller has to throw the error on.
 */
export function answeredMemoryProblem(
  error: unknown,
  line: string,
  output: { readonly io: ChatCommandIo; readonly json: boolean; readonly endsChat: boolean },
): boolean {
  const problem =
    memoryFileProblem(error) ?? (output.endsChat ? memoryCommandFailure(error, line) : undefined);
  if (problem === undefined) return false;
  const token = tokenOf(line);
  const answer = { protocol: "omega-chat-command-error/v0", token, reason: problem.reason };
  writeOut(
    output.io,
    output.json || line.split(/\s+/u).includes("--json")
      ? `${JSON.stringify({ commandError: { ...answer, detail: problem.text } })}\n`
      : `\n  ${token}: ${problem.text}\n`,
  );
  return true;
}
