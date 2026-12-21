// Tutorial "Give an agent skills, and keep only the ones that help", step 3: measure each candidate
// skill on held-out questions, without it and then with it, and keep only the skills that help.
import {
  createProviderFromModel,
  readCapabilityPackFromDirectory,
  runAgent,
  SkillRegistry,
  type ExecutePort,
  type ModelProvider,
  type RunOutput,
  type SkillManifest
} from "@omega/core";
import { defineHarness, type HarnessHandle, type SkillAdmissionResult } from "@omega/sdk";
import { SKILLS_DIR } from "./01-read-the-skill.ts";
import { analyst, runSql } from "./02-give-it-to-an-agent.ts";
import { createShop, readRows } from "./shop.ts";

/** Questions the skills were not written from, each with the query that answers it. */
export const HELD_OUT = [
  {
    id: "march-revenue",
    question: "What was our revenue in March 2026?",
    answerKey: "SELECT SUM(total_cents) / 100.0 FROM orders " +
      "WHERE status = 'paid' AND placed_on LIKE '2026-03%'"
  },
  {
    id: "march-orders",
    question: "How many orders did we get in March 2026?",
    answerKey: "SELECT COUNT(*) FROM orders WHERE placed_on LIKE '2026-03%'"
  }
];

/** Did any query that worked return the expected figure, in dollars or in cents? */
export function reachedFigure(result: RunOutput, expected: unknown): boolean {
  const want = Number(expected);
  const values = result.toolResults
    .filter((call) => call.name === "run_sql" && call.ok)
    .flatMap((call) => (call.content as { rows?: Record<string, unknown>[] } | undefined)?.rows ?? [])
    .flatMap((row) => Object.values(row).map(Number));
  return values.some((value) => Math.abs(value - want) < 0.005 || Math.abs(value - want * 100) < 0.5);
}

/** Ask the analyst a held-out question, with or without one skill. Exit code 0: it matched. */
export function askAnalyst(db: string, provider: ModelProvider, skill?: SkillManifest, failed: string[] = []) {
  const run: ExecutePort = async (question) => {
    const skills = new SkillRegistry();
    if (skill !== undefined) skills.register(skill); // (1)
    const named = skill === undefined ? [] : [skill.name];
    const result = await runAgent(analyst(provider.id, named, [runSql(db)]), question, {
      providers: [provider],
      skills
    }).catch((error: Error) => {
      failed.push(error.message); // (3)
      throw error;
    });
    const answerKey = HELD_OUT.find((probe) => probe.question === question)?.answerKey;
    const expected = answerKey && Object.values(readRows(db, answerKey)[0] ?? {})[0]; // (2)
    const matched = expected !== undefined && reachedFigure(result, expected);
    return { exitCode: matched ? 0 : 1, stdout: String(result.content), stderr: "" };
  };
  return run;
}

/** Print the verdict, and each question's result without the skill and with it. */
export function printAdmission(skill: SkillManifest, admission: SkillAdmissionResult) {
  console.log(`${skill.name}: ${admission.admitted ? "kept" : "refused"}`);
  const mark = (reached: unknown) => (reached === true ? "pass" : "fail");
  for (const check of admission.decision?.groundTruthReceipts[0]?.checks ?? []) {
    if (!check.id.startsWith("probe:")) continue;
    const { baselineReached, withToolReached } = check.metadata ?? {};
    const id = check.id.slice("probe:".length).padEnd(14);
    console.log(`  ${id} without: ${mark(baselineReached)}  with: ${mark(withToolReached)}`);
  }
}

/** Measure one candidate in a governed runtime: without the skill, then with it. */
export function measure(
  harness: HarnessHandle,
  skill: SkillManifest,
  provider: ModelProvider,
  db: string,
  failed: string[] = []
) {
  const candidate = harness.defineSkill({
    manifest: skill,
    heldOutEval: HELD_OUT.map(({ id, question }) => ({ id, script: question })), // (1)
    heldOutProbeEnv: {
      executeWithout: askAnalyst(db, provider, undefined, failed),
      executeWith: askAnalyst(db, provider, skill, failed)
    },
    forgedBy: "analytics-team" // (2)
  });
  return candidate.admit(); // (3)
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-4o-mini"),
  db = createShop(),
  rootDir = ".omega/agent-skills/harness"
) {
  const pack = await readCapabilityPackFromDirectory({ root: SKILLS_DIR });
  const harness = await defineHarness({ name: "analytics", rootDir, sandbox: "local" }).start();
  const kept: SkillManifest[] = [];
  const admissions: SkillAdmissionResult[] = [];
  const failed: string[] = [];
  try {
    for (const { manifest: skill } of pack.skills) {
      const admission = await measure(harness, skill, provider, db, failed);
      printAdmission(skill, admission);
      admissions.push(admission);
      if (admission.admitted) kept.push(skill);
    }
  } finally {
    await harness.stop();
  }
  if (failed.length > 0) {
    const runs = pack.skills.length * HELD_OUT.length * 2;
    console.log(`${failed.length} of ${runs} runs failed, so these verdicts measure the failures, not the skills: ${failed[0]}`);
    process.exitCode = 1;
  }
  return { kept, admissions, failed };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
