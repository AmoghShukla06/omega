import { ownField } from "./own-fields.js";
import type { Message, ToolCall } from "./types.js";

/** What the model reads for a call whose result the transcript does not hold. */
const UNRECORDED_RESULT = JSON.stringify({
  ok: false,
  error: "No result was recorded for this tool call. It may or may not have run.",
});

/**
 * The messages with every tool call and tool result paired, as model providers require. Imported history can break the
 * pairs (a saved run that stopped mid-call, a transcript cut in the middle), and one broken pair fails the whole request.
 *
 * A result with no earlier call is left out. A call with no later result stays and gets a result that says none was
 * recorded, so the model knows the call was made and may have had its effect. A result names its call by `toolCallId`
 * or, without one, by `name`. Pure: kept messages are the same objects in the same order, and a list with nothing to
 * pair is returned as is.
 */
export function pairToolMessages(messages: Message[]): Message[] {
  // Read backwards, so a result belongs to the nearest earlier call even when a later turn reuses the call id.
  const unclaimed = new Map<string, number[]>();
  const added = new Map<number, Message[]>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const role = ownField(message, "role");
    if (role === "tool") {
      const callId = ownField(message, "toolCallId");
      const key = callId !== undefined ? `id:${callId}` : `name:${ownField(message, "name")}`;
      const same = unclaimed.get(key);
      if (same === undefined) unclaimed.set(key, [index]);
      else same.push(index);
      continue;
    }
    const made = role === "assistant" ? ownField(message, "toolCalls") : undefined;
    if (!Array.isArray(made)) continue;
    const calls = made.filter((call) => typeof call?.id === "string"); // imported JSON: an entry with no id has nothing to pair
    const answers = calls.map((call) => [`id:${call.id}`, `name:${call.id}`, `name:${call.name}`]);
    const missing = calls.filter((_, at) => !answers[at]!.some((key) => unclaimed.has(key)));
    if (missing.length > 0) added.set(index, missing.map(unrecordedResult));
    for (const key of answers.flat()) unclaimed.delete(key);
  }
  if (unclaimed.size === 0 && added.size === 0) return messages;
  const orphans = new Set([...unclaimed.values()].flat());
  return messages.flatMap((message, index) =>
    orphans.has(index) ? [] : [message, ...(added.get(index) ?? [])],
  );
}

function unrecordedResult(call: ToolCall): Message {
  return { role: "tool", name: call.name, toolCallId: call.id, content: UNRECORDED_RESULT };
}
