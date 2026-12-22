// The script behind the team example's "What the reviewer sees" block: the tools, the system prompt
// and the developer messages of the reviewer's first request, recorded under wire replay. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tool-forge/team-builds-tools-model-view.ts
import { withReplay } from "@omega/core/testing";
import { ANALYST, RECORDED } from "./team-builds-tools-output.ts";
import { main as example } from "./team-builds-tools.ts";

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its report; this script prints one request
  try {
    const { requests } = await withReplay({ exchanges: RECORDED }, () => example("openai:gpt-4o-mini"));
    const first = requests[ANALYST.length]!.view; // the reviewer's first request
    const indent = (text: string) => text.split("\n").map((line) => (line ? `  ${line}` : ""));
    const developer = first.messages.filter((m) => m.role === "developer").flatMap((m) => indent(m.text));
    return [`tools: ${first.tools.join(", ")}`, "system:", ...indent(first.system), "developer:", ...developer];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
