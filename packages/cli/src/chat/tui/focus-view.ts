import type { TuiMessage, TuiToolCard } from "./types.js";

export type FocusItem =
  | { readonly kind: "collapsed"; readonly id: string; readonly text: string }
  | { readonly kind: "message"; readonly message: TuiMessage }
  | { readonly kind: "files"; readonly id: string; readonly files: readonly string[] };

/** The latest human turn: slash-command echoes are controls, not conversation turns. */
function isConversationUserMessage(message: TuiMessage): boolean {
  return (
    message.role === "user" &&
    !message.text.trimStart().startsWith("/") &&
    !message.text.trimStart().startsWith("!")
  );
}

function oneLine(text: string, max = 180): string {
  const compact = text.replace(/\s+/gu, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function lastIndexWhere(
  messages: readonly TuiMessage[],
  predicate: (message: TuiMessage) => boolean,
): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (predicate(messages[index]!)) return index;
  }
  return -1;
}

function failedTools(message: TuiMessage): readonly TuiMessage[] {
  if (message.role !== "tool") return [];
  if (message.tool !== undefined && message.tool.state === "failed") return [message];
  if (message.toolGroup === undefined) return [];
  return message.toolGroup
    .filter((tool) => tool.state === "failed")
    .map((tool, index) => ({
      id: `${message.id}-failed-${index}`,
      role: "tool" as const,
      text: tool.detail ?? "",
      tool,
    }));
}

function toolFiles(tool: TuiToolCard | undefined): readonly string[] {
  return tool?.diffSummary?.files.map((file) => file.path) ?? [];
}

function editedFiles(message: TuiMessage): readonly string[] {
  if (message.role !== "tool") return [];
  if (message.tool !== undefined) return toolFiles(message.tool);
  return message.toolGroup?.flatMap(toolFiles) ?? [];
}

function previousTurnSummary(messages: readonly TuiMessage[], turn: number): string {
  const user = messages.find(isConversationUserMessage);
  const answer = [...messages].reverse().find((message) => message.role === "assistant");
  const failed = messages.flatMap(failedTools).length;
  const files = [...new Set(messages.flatMap(editedFiles))];
  const parts = [`earlier ${turn}`];
  if (user !== undefined) parts.push(`you: ${oneLine(user.text)}`);
  if (answer !== undefined) parts.push(`omega: ${oneLine(answer.text)}`);
  if (failed > 0) parts.push(`${failed} failed tool${failed === 1 ? "" : "s"}`);
  if (files.length > 0) parts.push(`${files.length} file${files.length === 1 ? "" : "s"} edited`);
  return parts.join(" · ");
}

/**
 * Build the small, current-state projection used by focus mode. Earlier turns become one-line
 * receipts; the latest turn keeps the prompt, final answer, failed tool cards, and exact changed
 * file paths. Successful tool output stays available in Ctrl-T instead of competing with the answer.
 */
export function buildFocusItems(messages: readonly TuiMessage[]): readonly FocusItem[] {
  const latestUserIndex = lastIndexWhere(messages, isConversationUserMessage);
  const latestStart =
    latestUserIndex >= 0
      ? latestUserIndex
      : Math.max(
          0,
          lastIndexWhere(
            messages,
            (message) => message.role === "assistant" || message.role === "tool",
          ),
        );
  const beforeLatest = messages.slice(0, latestStart);
  const priorTurns: TuiMessage[][] = [];
  let current: TuiMessage[] = [];
  for (const message of beforeLatest) {
    if (isConversationUserMessage(message) && current.length > 0) {
      priorTurns.push(current);
      current = [];
    }
    if (message.role !== "system" || message.text.trim().length > 0) current.push(message);
  }
  if (current.length > 0) priorTurns.push(current);

  const items: FocusItem[] = priorTurns.map((turn, index) => ({
    kind: "collapsed",
    id: `focus-earlier-${index}`,
    text: previousTurnSummary(turn, index + 1),
  }));

  const latest = messages.slice(latestStart);
  if (latest.length === 0) {
    return items;
  }
  const latestAnswer = [...latest].reverse().find((message) => message.role === "assistant");
  const selected = latest.filter(
    (message) =>
      (message.role === "user" && isConversationUserMessage(message)) ||
      failedTools(message).length > 0 ||
      message === latestAnswer,
  );
  for (const message of selected) {
    if (message.role === "tool") {
      for (const failure of failedTools(message)) items.push({ kind: "message", message: failure });
    } else {
      items.push({ kind: "message", message });
    }
  }

  const files = [...new Set(latest.flatMap(editedFiles))];
  if (files.length > 0) {
    items.push({ kind: "files", id: "focus-edited-files", files });
  }
  return items;
}

/** Convert focus items into the message list consumed by the bounded fullscreen transcript. */
export function focusMessages(messages: readonly TuiMessage[]): readonly TuiMessage[] {
  return buildFocusItems(messages).flatMap((item) => {
    if (item.kind === "message") return [item.message];
    if (item.kind === "collapsed") {
      return [{ id: item.id, role: "system" as const, text: item.text }];
    }
    return [
      {
        id: item.id,
        role: "system" as const,
        text: `files edited:\n${item.files.map((file) => `• ${file}`).join("\n")}`,
      },
    ];
  });
}
