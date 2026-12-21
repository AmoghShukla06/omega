// The safety floor: a category cannot be set below its floor, an always-ask action class cannot be
// set below always_ask, every tier maps to an approval policy that asks, and an org may only tighten.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALWAYS_ASK_ACTION_CLASSES,
  assertActionClassFloor,
  autonomyToApprovalPolicy,
  defineWorkAgent,
  isWorkAgentError,
  tightenApprovalPolicy
} from "@omega/core";

const refusal = (run: () => unknown) => {
  try {
    run();
    return "allowed";
  } catch (error) {
    return isWorkAgentError(error) ? error.code : String(error);
  }
};

export async function main() {
  const loosened = refusal(() => defineWorkAgent({ name: "w", autonomy: { code: "free" } }));
  console.log(`code set to free: ${loosened}`);
  console.log(`always-ask classes: ${[...ALWAYS_ASK_ACTION_CLASSES].join(", ")}`);
  const payments = refusal(() => assertActionClassFloor("payments", "ask_first"));
  console.log(`payments at ask_first: ${payments}`);

  for (const tier of ["free", "ask_first", "always_ask"] as const) {
    console.log(`${tier} -> ${autonomyToApprovalPolicy(tier).riskyActions}`);
  }
  const tightened = tightenApprovalPolicy(autonomyToApprovalPolicy("free"), "deny");
  console.log(`org tightens to: ${tightened.riskyActions}`);

  const work = await defineWorkAgent({ name: "w", sandbox: "local", rootDir: mkdtempSync(join(tmpdir(), "floor-")) })
    .start();
  const offList = refusal(() => work.defineCategoryTool("research", {
    name: "send_email",
    description: "Send an email.",
    handler: async () => ({ sent: true })
  }));
  console.log(`research tool send_email: ${offList}`);
  const denied = work.graduateCategory("operations", { accountId: "acme", tighten: "deny" });
  console.log(`operations with tighten deny: ${denied.approvalPolicy?.riskyActions}`);
  const noTrigger = refusal(() => work.graduateCategory("data", {
    accountId: "acme",
    scheduledTaskInput: { kind: "command-plan", steps: [{ command: "node", args: ["-v"] }] }
  }));
  console.log(`standing plan with no schedule: ${noTrigger}`);
  await work.stop();
}

if (process.argv[1] === import.meta.filename) await main();
