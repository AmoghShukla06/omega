// The output block under "Minimal example" on integrations/models/deepseek: runs deepseek.ts
// against recorded DeepSeek replies (no key, no network) and prints where each request went and
// what it carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./deepseek.ts";
import { describeRun } from "./vendor-wire.ts";

export const main = () => describeRun("DEEPSEEK_API_KEY", "deepseek:deepseek-flash", example);

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
