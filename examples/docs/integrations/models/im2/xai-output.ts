// The output block under "Minimal example" on integrations/models/xai: runs xai.ts
// against recorded xAI replies (no key, no network) and prints where each request went and what it
// carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./xai.ts";
import { describeRun } from "./vendor-wire.ts";

export const main = () => describeRun("XAI_API_KEY", "xai:grok-4.3", example);

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
