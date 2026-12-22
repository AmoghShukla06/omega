// Run tool-result-hook.ts both ways with no API key, and print what the second request carried.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-result-hook.ts";

export const search: ReplayExchange = replyExchange(MODELS.openai, {
  id: "01",
  toolCalls: [{ id: "call_01", name: "search_flights", arguments: { from: "LIS", to: "PDL" } }]
});

export async function main() {
  const lines: string[] = [];
  for (const hook of ["note", "finalize"] as const) {
    const reply = replyExchange(MODELS.openai, { id: "02", text: "No flights tomorrow; try Terceira." });
    const { requests } = await withReplay({ exchanges: [search, reply] }, () => example(hook));
    const second = requests[1]!;
    const choice = second.body.tool_choice;
    const added = second.view.messages
      .slice(1)
      .filter((message) => message.role !== "developer")
      .map((message) => `${message.role} "${message.text}"`);
    const notice = second.view.messages.some((message) => message.role === "developer" && message.text.startsWith("[FINAL RESPONSE REQUIRED]"));
    lines.push(`${hook}: request 2 tool_choice ${choice === undefined ? "not set" : JSON.stringify(choice)}`);
    if (added.length > 0) lines.push(`${hook}: request 2 adds ${added.join("; ")}`);
    if (notice) lines.push(`${hook}: request 2 adds a developer message: [FINAL RESPONSE REQUIRED]`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
