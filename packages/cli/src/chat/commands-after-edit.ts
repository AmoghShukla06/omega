import type { ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import type { ChatCommandsAfterEdit, ChatToolCallRecord } from "./types.js";
import { commandLineFromArgs, oneLine, stringArg, truncateText } from "./utils.js";

const FILE_EDIT_TOOLS = new Set(["file_write", "edit_file", "file_delete", "file_move"]);
const COMMAND_TOOLS = new Set(["shell", "terminal_exec"]);
const MAX_COMMANDS = 10;
const MAX_COMMAND_CHARS = 200;

function contentField(result: ToolResult, key: string): unknown {
  const content = result.content;
  return content !== null && typeof content === "object" && !Array.isArray(content)
    ? (content as Record<string, unknown>)[key]
    : undefined;
}

function changedAFile(result: ToolResult): boolean {
  return FILE_EDIT_TOOLS.has(result.name) && result.ok && contentField(result, "ok") !== false;
}

function commandText(result: ToolResult, call: ChatToolCallRecord | undefined): string {
  const args = call === undefined ? undefined : ownField(call, "arguments");
  if (args === undefined)
    return call?.argumentDigest !== undefined
      ? `${result.name} #${call.argumentDigest}`
      : result.name;
  const text = oneLine(
    result.name === "terminal_exec"
      ? commandLineFromArgs(args)
      : (stringArg(args, "command") ?? commandLineFromArgs(args)),
  );
  return text.length > 0 ? truncateText(text, MAX_COMMAND_CHARS) : result.name;
}

/**
 * The shell commands a turn ran after its last successful file-tool edit, with each one's exit code, read from the turn's
 * own tool log (`run.toolResults` in run order, joined to the masked call records by id), never from the answer's prose.
 * Absent when the turn changed no file through a file tool. A shell command can itself change files, so this is a log of
 * what ran, not a verdict that the change was checked.
 */
export function commandsAfterLastEdit(
  results: readonly ToolResult[],
  calls: readonly ChatToolCallRecord[],
): ChatCommandsAfterEdit | undefined {
  let lastEdit = -1;
  results.forEach((result, index) => {
    if (changedAFile(result)) lastEdit = index;
  });
  if (lastEdit < 0) return undefined;
  const callsById = new Map(calls.map((call) => [call.id, call]));
  const edit = results[lastEdit]!;
  const editCall = callsById.get(edit.id);
  const editArgs = editCall === undefined ? undefined : ownField(editCall, "arguments");
  const path =
    editArgs !== undefined ? (stringArg(editArgs, "to") ?? stringArg(editArgs, "path")) : undefined;
  const commands = results
    .slice(lastEdit + 1)
    .filter((result) => COMMAND_TOOLS.has(result.name))
    .map((result) => {
      const exitCode = contentField(result, "exitCode");
      return {
        command: commandText(result, callsById.get(result.id)),
        ...(!result.ok
          ? { notRun: true as const }
          : typeof exitCode === "number"
            ? { exitCode }
            : {}),
        ...(contentField(result, "timedOut") === true ? { timedOut: true as const } : {}),
      };
    });
  const omitted = Math.max(0, commands.length - MAX_COMMANDS);
  return {
    lastEdit: { tool: edit.name, ...(path !== undefined ? { path } : {}) },
    commands: commands.slice(omitted),
    ...(omitted > 0 ? { omitted } : {}),
  };
}

/** One plain line for a one-shot run's text output: what ran after the last edit, or that nothing did. */
export function formatCommandsAfterEdit(record: ChatCommandsAfterEdit): string {
  const outcome = (command: ChatCommandsAfterEdit["commands"][number]): string =>
    command.notRun === true
      ? "not run"
      : command.timedOut === true
        ? "timed out"
        : `exit ${command.exitCode ?? "?"}`;
  const listed = record.commands
    .map((command) => `${command.command} (${outcome(command)})`)
    .join("; ");
  const earlier = record.omitted !== undefined ? `${record.omitted} earlier, then ` : "";
  return record.commands.length === 0
    ? "Commands run after the last file edit: none"
    : `Commands run after the last file edit: ${earlier}${listed}`;
}
