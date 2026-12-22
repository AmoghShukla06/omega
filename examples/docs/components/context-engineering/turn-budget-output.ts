// The output block under the turn-limit example: runs turn-budget.ts against four recorded OpenAI
// replies (three tool calls, then the answer; no key, no network) and prints, per request, the
// message the runtime added (a [BUDGET] message cut after its first two sentences). On this route
// each one is a developer message placed where it was shown, and it stays in the later requests.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./turn-budget.ts";

const MODEL = "openai:gpt-4o-mini";
const call = (id: string, topic: string) =>
  replyExchange(MODEL, { id, toolCalls: [{ id: `call_${id}`, name: "look_up", arguments: { topic } }] });
export const RECORDED = [call("01", "Lisbon"), call("02", "Oporto"), call("03", "Faro"), replyExchange(MODEL, { id: "04", text: "All three are cities in Portugal." })];

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  const notices = (index: number) => requests[index]!.view.messages.filter((m) => m.role === "developer");
  const lines = requests.map((request, index) => {
    const added = notices(index).slice(index > 0 ? notices(index - 1).length : 0).map((m) => m.text.split("\n")[0]).join(" ")
      || "(nothing)";
    const shown = added.startsWith("[BUDGET]") ? `${added.slice(0, added.indexOf("NOW.") + 4)} ...` : added; // the rest is long
    const choice = request.body.tool_choice === "none" ? ", tool_choice none" : "";
    return `request ${index + 1}${choice}: ${shown}`;
  });
  return [...lines, `answer: ${String(result.content)}`];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
