// SkillDefinition's held-out eval: admit a skill only when an agent answers better with it than
// without it. Each probe's `script` is a question; the probe passes when the answer offers credit.
import { runAgent, SkillRegistry, type ExecutePort, type SkillManifest } from "@omega/core";
import { defineHarness } from "@omega/sdk";

const refunds: SkillManifest = {
  name: "refunds",
  version: "1.2.0",
  description: "Refund policy.",
  instructions: "After 30 days, offer store credit instead of a refund."
};

function askSupportDesk(skills: SkillRegistry): ExecutePort {
  return async (question) => {
    const result = await runAgent(
      {
        name: "Support desk",
        instructions: "Answer customers in one sentence.",
        model: "openai:gpt-4o-mini" // (1)
      },
      question,
      { skills }
    );
    const answer = String(result.content);
    const passed = /store credit/i.test(answer); // (2)
    return { exitCode: passed ? 0 : 1, stdout: answer, stderr: "" };
  };
}

export async function main(rootDir: string) {
  const harness = await defineHarness({ name: "support", rootDir, sandbox: "local" }).start();
  try {
    const skill = harness.defineSkill({
      manifest: refunds,
      heldOutEval: [
        { id: "late-refund", script: "Order A-17 arrived 40 days ago. Can I get a refund?" } // (3)
      ],
      heldOutProbeEnv: {
        executeWithout: askSupportDesk(new SkillRegistry()), // (4)
        executeWith: askSupportDesk(new SkillRegistry().register(refunds))
      },
      forgedBy: "skill-author" // (5)
    });
    const admission = await skill.admit(); // (6)
    return { admission, admitted: skill.admitted };
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2] ?? ".omega/harness"));
