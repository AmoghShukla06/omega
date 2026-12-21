// SkillDefinition: a governed runtime admits a skill only after its gates pass.
import { defineHarness } from "@omega/sdk";

export async function main(rootDir: string) {
  const harness = await defineHarness({ name: "support", rootDir, sandbox: "local" }).start();
  try {
    const skill = harness.defineSkill({
      manifest: { name: "refunds", version: "1.2.0", description: "Refund policy." }, // (1)
      signature: { keyEnv: "SUPPORT_SKILL_KEY" } // (2)
    });
    const early = (() => {
      try {
        return skill.toGrant();
      } catch (error) {
        return (error as Error).message; // (3)
      }
    })();
    const admission = await skill.admit(); // (4)
    return { early, admission, admitted: skill.admitted };
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2] ?? ".omega/harness"));
