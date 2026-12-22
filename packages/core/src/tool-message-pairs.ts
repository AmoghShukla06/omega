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
 * A result with no earlier call is left out, unless `keepUnmatched` says the provider's server may hold its call. A call
 * with no later result stays and gets a result that says none was recorded, so the model knows the call was made and may
 * have had its effect. That turn's results then follow the call in call order, because some providers (Ollama, Gemini)
 * pair by position. Pure: kept messages are the same objects, and a list with nothing to pair is returned as is.
 */
export function pairToolMessages(messages: Message[], keepUnmatched = false): Message[] {
  // Read backwards, so a result belongs to the nearest earlier call even when a later turn reuses the call id.
  let unclaimed: number[] = [];
  const replaced = new Map<number, Message[]>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const role = ownField(message, "role");
    if (role === "tool") {
      unclaimed.unshift(index);
      continue;
    }
    const made = role === "assistant" ? ownField(message, "toolCalls") : undefined;
    if (!Array.isArray(made)) continue;
    const calls = made.filter(
      (call): call is ToolCall => call !== null && typeof call === "object",
    );
    const results = calls.map((): number[] => []);
    for (const answers of [answersById, answersByName]) {
      unclaimed = unclaimed.filter((at) => {
        const matching = results.filter((_, call) => answers(messages[at]!, calls[call]!));
        const claimed = matching.find((own) => own.length === 0) ?? matching[0];
        claimed?.push(at);
        return claimed === undefined;
      });
    }
    // Imported JSON: a call with no id cannot be named by an added result, so it stays as it is.
    const missing = calls.map(
      (call, at) => results[at]!.length === 0 && typeof call.id === "string",
    );
    if (!missing.includes(true)) continue;
    const inCallOrder = calls.flatMap((call, at) =>
      missing[at] ? [unrecordedResult(call)] : results[at]!.map((own) => messages[own]!),
    );
    for (const at of results.flat()) replaced.set(at, []);
    replaced.set(index, [message, ...inCallOrder]);
  }
  if (!keepUnmatched) for (const at of unclaimed) replaced.set(at, []);
  if (replaced.size === 0) return messages;
  return messages.flatMap((message, index) => replaced.get(index) ?? [message]);
}

/** A result names its call by `toolCallId` or, without one, by `name`: the id a provider sends for it. */
function answersById(result: Message, call: ToolCall): boolean {
  const id = ownField(result, "toolCallId") ?? ownField(result, "name");
  return id !== undefined && id === call.id;
}

/** Imported JSON can lack the id on either side (absent, `null`): the tool's name decides, or the place of an unnamed result. */
function answersByName(result: Message, call: ToolCall): boolean {
  if (typeof ownField(result, "toolCallId") === "string" && typeof call.id === "string")
    return false;
  return (ownField(result, "name") ?? call.name) === call.name;
}

function unrecordedResult(call: ToolCall): Message {
  return { role: "tool", name: call.name, toolCallId: call.id, content: UNRECORDED_RESULT };
}
