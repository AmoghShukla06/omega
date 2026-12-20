// Run incident-desk.ts on recorded replies: the story it prints, then, per incident, the organ
// messages each fixer request carried (a dash for none). An organ hint is a developer message on this
// route and stays in the requests after it, so a request counts only the hints it added.
import { withReplay } from "@omega/core/testing";
import { main as example } from "./incident-desk.ts";
import { incidentExchanges } from "./replies.ts";

const ORGANS = ["PRESSURE", "TOOL-SKILL", "ADVERSARIAL-VERIFY"];
const TAG = new RegExp(`\\[(${ORGANS.join("|")})\\]`, "g");

export async function main() {
  delete process.env.OMEGA_LIVE_MODEL;
  const replay = await withReplay({ exchanges: incidentExchanges() }, () => example());
  const hints = (index: number) => replay.requests[index]!.view.messages.filter((m) => m.role === "developer").map((m) => m.text);
  const perRequest = replay.requests.map((r, index) => {
    // The previous request's hints are carried over when this request continues the same run.
    const before = index > 0 ? hints(index - 1) : [];
    const previous = before.every((text, at) => hints(index)[at] === text) ? before.length : 0;
    const said = r.view.messages.filter((m) => m.role !== "developer").map((m) => m.text);
    const text = [r.view.system, ...said, ...hints(index).slice(previous)].join("\n");
    const found = new Set([...text.matchAll(TAG)].map((m) => m[1]));
    return ORGANS.filter((organ) => found.has(organ)).join(" ") || "-";
  });
  const lines = [
    `inc-1 fixer requests: ${perRequest.slice(1, 8).join(" | ")}`,
    `inc-2 fixer requests: ${perRequest.slice(9).join(" | ")}`
  ];
  for (const line of lines) console.log(line);
  return { ...replay, lines };
}

if (process.argv[1] === import.meta.filename) await main();
