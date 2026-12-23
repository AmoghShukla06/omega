// The Learning path page's checkpoints: each step's command, run from the repository root exactly as
// the page shows it, with no API key. A step passes when its command exits 0 and prints the line the
// step's page shows first.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = fileURLToPath(new URL("../../../../../../", import.meta.url));
const REPLAY = ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts"];

/** Step name -> [node arguments, a line the output must contain]. */
export const CHECKPOINTS: Record<string, [string[], string]> = {
  "1. Install": [["packages/cli/dist/index.js", "--version"], "1.9.0"],
  "2. Quickstart": [["--import", "tsx", "examples/docs/get-started/hello-no-key.ts"], "tool get_weather ok=true"],
  "3. Agents": [[...REPLAY, "examples/docs/components/agents/smallest-example-output.ts"], "Order A-1042"],
  "4. Tools": [[...REPLAY, "examples/docs/components/tools/smallest-example-output.ts"], "tool check_stock ok=true"],
  "5. Approvals": [
    [...REPLAY, "examples/docs/components/approvals-and-hitl/smallest-example-output.ts"],
    '"approval":"rejected"'
  ],
  "6. Memory": [[...REPLAY, "examples/docs/memory/in-agents/trip-assistant-output.ts"], "recalled 2, stored 2"],
  "7. Workflows": [
    [...REPLAY, "examples/docs/orchestration/workflows/smallest-example-output.ts"],
    "succeeded: input -> lookup -> reply -> final"
  ],
  "8. Handoffs": [
    [...REPLAY, "examples/docs/orchestration/handoffs-and-teams/smallest-example-output.ts"],
    "route: triage -> billing"
  ],
  "9. Evals": [[...REPLAY, "examples/docs/production/evals/smallest-example-output.ts"], "order-desk: 1/2 cases passed"],
  "10. Traces": [[...REPLAY, "examples/docs/production/observability/smallest-example-no-key.ts"], "spans exported"],
  "11. Support desk": [[...REPLAY, "examples/docs/tutorials/support-desk/checkpoint.ts", "4"], "turn 1 (triage -> billing)"],
  "12. Guard it": [
    [...REPLAY, "examples/docs/tutorials/guard-a-support-agent/checkpoint.ts", "5"],
    'argumentsEditedBy=["clamp-refunds"]'
  ],
  "13. Summarize feedback": [
    [...REPLAY, "examples/docs/tutorials/summarize-feedback/checkpoint.ts", "4"],
    "succeeded: incident fb-03, incident fb-07, paged fb-03"
  ],
  "14. Web chat app": [[...REPLAY, "examples/docs/tutorials/web-chat-app/checkpoint.ts", "4"], "cancelled: A-1042 store_credit"],
  "15. Ship it": [[...REPLAY, "examples/docs/production/checklist/deployment-check.ts"], "healthy: Deployment ready"]
};

function run(args: readonly string[]) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/(_API_KEY|_TOKEN)$|^OMEGA_(?!STORE_KEY$)|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_TEST_CONTEXT$/.test(key)) {
      env[key] = value;
    }
  }
  env.NODE_NO_WARNINGS = "1";
  return spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: "utf8", timeout: 90_000 });
}

for (const [step, [args, expected]] of Object.entries(CHECKPOINTS)) {
  test(`checkpoint ${step}: node ${args.slice(-2).join(" ")}`, () => {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(expected), `expected "${expected}" in:\n${result.stdout}`);
  });
}
