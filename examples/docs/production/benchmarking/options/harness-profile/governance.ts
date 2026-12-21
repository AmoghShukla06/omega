// HarnessProfile.governance, and the modelPriceTable a spend budget needs: one task that writes a
// file, run under each posture. The model is a stand-in that asks for one file_write and then
// answers; it declares the output cap and input estimate a spend budget requires.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHarnessAgent,
  leanProfile,
  type CreateHarnessAgentOptions,
  type GovernanceConfig
} from "@omega/agent-harness";
import type { ModelProvider } from "@omega/core";
import { done, standInModel, writeFileCall } from "../stand-in-model.ts";

const governed = (governance: Partial<GovernanceConfig>) =>
  leanProfile({ webSearch: false, governance: { ...leanProfile().governance, ...governance } });
const prices = { "local-model": { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 } };

type Arm = [Partial<GovernanceConfig>, Partial<CreateHarnessAgentOptions>?];

export const ARMS: Record<string, Arm> = {
  "auto-approve": [{ approval: "auto-approve" }], // (1)
  "deny-high": [{ approval: "deny-high" }], // (2)
  preActionDeny: [{ preActionDeny: true }], // (3)
  syscallAudit: [{ syscallAudit: true }], // (4)
  "budget, no prices": [{ spendBudget: { maxRunUsd: 0.05, maxRunTokens: 1_000 } }], // (5)
  "budget, prices": [{ spendBudget: { maxRunTokens: 1_000 } }, { modelPriceTable: prices }],
  "budget, 20 tokens": [{ spendBudget: { maxRunTokens: 20 } }, { modelPriceTable: prices }]
};

export async function main(model: () => ModelProvider) {
  const rows = [];
  for (const [arm, [governance, extra]] of Object.entries(ARMS)) {
    const workdir = mkdtempSync(join(tmpdir(), "omega-harness-"));
    const profile = governed(governance);
    const agent = createHarnessAgent({ provider: model(), profile, ...extra, sandboxKind: "local" });
    const result = await agent.runTask({ taskId: "write", goal: "Write hi to out.txt.", workdir });
    const audit = existsSync(`${workdir}.audit`) ? readdirSync(`${workdir}.audit`) : [];
    rows.push({ arm, result, wrote: existsSync(join(workdir, "out.txt")), audit });
    rmSync(workdir, { recursive: true, force: true });
    rmSync(`${workdir}.audit`, { recursive: true, force: true });
  }
  return rows;
}

if (process.argv[1] === import.meta.filename) {
  const model = () =>
    standInModel([writeFileCall, done], {
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 }
    });
  for (const { arm, result, wrote, audit } of await main(model)) {
    const cost = result.usage?.costUsd !== undefined ? `; $${result.usage.costUsd.toFixed(5)}` : "";
    const ledger = audit.length > 0 ? `; ${audit.join(" ")}` : "";
    const why = result.error !== undefined ? `\n    ${result.error.split(/[:.] /)[0]}` : "";
    const file = wrote ? "written" : "not written";
    console.log(`${arm}: ${result.status}; out.txt ${file}; tool failures ${result.toolFailures}${cost}${ledger}${why}`);
  }
}
