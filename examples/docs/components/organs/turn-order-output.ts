// Run turn-order.ts on recorded replies and print, for each request, the organ hints it added in the
// order the model read them, then the organ trace events of the run. On this route a hint is a
// developer message placed where it was shown, and it stays in every later request.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./turn-order.ts";

const check = (id: string): ReplayExchange =>
  replyExchange(MODELS.openai, {
    id,
    toolCalls: [{ id: `call_${id}`, name: "rollout_status", arguments: { rollout: "checkout-42" } }]
  });

export const RECORDED: readonly ReplayExchange[] = [
  check("01"),
  check("02"),
  check("03"),
  check("04"),
  check("05"),
  check("06"),
  check("07"),
  replyExchange(MODELS.openai, { id: "08", text: "Rollout checkout-42 is live." })
];

/** The bracketed organ tags a request carried, in the order the model read them. */
export function tags(view: { system: string; messages: readonly { text: string }[] }): string[] {
  const text = [view.system, ...view.messages.map((m) => m.text)].join("\n");
  return [...text.matchAll(/\[(CURIOSITY|PRESSURE|TOOL-SKILL|TOOL-FORGE|RESEARCH|CREATIVITY)\]/g)]
    .map((m) => m[0]);
}

type View = { system: string; messages: readonly { role: string; text: string }[] };

/** The organ tags a request added: the hints it carries past those of the request before it. */
export function addedTags(view: View, previous?: View): string[] {
  const hints = (v: View) => v.messages.filter((m) => m.role === "developer");
  const added = hints(view).slice(previous === undefined ? 0 : hints(previous).length);
  return tags({ system: previous === undefined ? view.system : "", messages: added });
}

export async function main() {
  delete process.env.OMEGA_LIVE_MODEL;
  const replay = await withReplay({ exchanges: RECORDED }, () => example());
  const lines = replay.requests.map(
    (r, i) => `request ${i + 1}: ${addedTags(r.view, replay.requests[i - 1]?.view).join(" ") || "-"}`
  );
  const kinds = new Set(replay.result.trace.events.map((e) => e.kind));
  const organEvents = [...kinds].filter((k) =>
    /^(curiosity|pressure|tool_skill|tool_forge|foraging|embodiment|context)\./.test(k)
  );
  lines.push(`trace: ${organEvents.join(", ")}`);
  lines.push(`answer: ${replay.result.result.content}`);
  for (const line of lines) console.log(line);
  return { ...replay, lines };
}

if (process.argv[1] === import.meta.filename) await main();
