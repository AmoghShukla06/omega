// The script behind the "Turn limits" output block on the agent options page: runs max-turns.ts
// (maxTurns: 2) against recorded replies in which the model calls a tool twice and then answers, and
// prints the notice the runtime added to each request, as the replay captured it. A notice is a
// developer message placed where it was shown, and it stays in the requests that follow.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main as maxTurns } from "./max-turns.ts";

const lookup = (n: number) =>
  callTools([{ id: `call_0${n}`, name: "lookup_order", arguments: { orderId: "A-1042" } }], `0${n}`);

export async function main(): Promise<string[]> {
  const exchanges = [lookup(1), lookup(2), answer("Order A-1042 has shipped.", "03")];
  const { requests } = await withReplay({ exchanges }, maxTurns);
  return requests.flatMap((request, index) => {
    const notices = (at: number) => requests[at]!.view.messages.filter((m) => m.role === "developer");
    const added = notices(index).slice(index > 0 ? notices(index - 1).length : 0).map((m) => m.text).join("\n");
    const choice = request.body.tool_choice === undefined ? "" : ` (tool_choice: ${String(request.body.tool_choice)})`;
    return [...(index > 0 ? [""] : []), `request ${index + 1}${choice} adds:`, added];
  });
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
