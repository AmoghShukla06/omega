// Challenge 2 of "Give an agent skills, and keep only the ones that help": fix the refused
// paid-orders-only draft so it stops breaking the order count, and measure it again.
import { fileURLToPath } from "node:url";
import { createProviderFromModel, type ModelProvider } from "@omega/core";
import { defineHarness } from "@omega/sdk";
import { readSkill } from "../01-read-the-skill.ts";
import { measure, printAdmission } from "../03-keep-what-helps.ts";
import { createShop } from "../shop.ts";

/** Version 0.2.0 of the draft, in this directory. */
export const FIXED_DRAFT = fileURLToPath(new URL("./paid-orders-only", import.meta.url));

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-4o-mini"),
  db = createShop(),
  rootDir = ".omega/agent-skills/harness"
) {
  const { skill } = await readSkill(FIXED_DRAFT); // (1)
  const harness = await defineHarness({ name: "analytics", rootDir, sandbox: "local" }).start();
  try {
    const admission = await measure(harness, skill, provider, db); // (2)
    printAdmission(skill, admission);
    return admission;
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
