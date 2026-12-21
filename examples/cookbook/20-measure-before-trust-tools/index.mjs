/**
 * Cookbook 20: measure a tool before you trust it.
 *
 * A tool your agent can call is not yet a tool you trust. The governed harness from `defineHarness()`
 * keeps the two apart: a tool defined with probes refuses every call until `admit()` has measured it.
 * Admission runs your probe scripts once without the tool and once with it, in a fresh sandbox
 * workspace, and promotes the tool only when the probes reach an outcome the baseline could not.
 * Every decision, promote or refusal, is appended to the harness's hash-chained promotion ledger.
 *
 * The recipe measures two word counters: one works and is admitted, one is buggy and is refused. It
 * then signs a skill, graduates an agent process into a managed spec that can only name admitted
 * grants, and hands the admitted tool to an agent.
 *
 * Keyless by default: admission runs real `node` subprocesses and needs no model, and the agent step
 * uses a scripted model. With OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1
 * for Gemini on Vertex AI) the agent step runs on that model, capped at three model calls.
 *
 *     node examples/cookbook/20-measure-before-trust-tools/index.mjs
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createManagedAgentSpec, defineHarness, isHarnessSdkError, runAgent, tool } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted } from "@omega/core/testing";

// 1. The tool body is a script. admit() writes it into a sandbox workspace and sets $OMEGA_TOOL to its
//    path. A probe exits 0 only when `node $OMEGA_TOOL <text>` prints the expected count, so without
//    the tool (no file) every probe fails, and with a correct tool every probe passes.
export const WORD_COUNT_SOURCE =
  'const text = (process.argv[2] ?? "").trim();\n' +
  'process.stdout.write(String(text === "" ? 0 : text.split(/\\s+/).length));\n';
// Version 0 counts characters instead of words: the kind of bug admission exists to catch.
export const BUGGY_WORD_COUNT_SOURCE = 'process.stdout.write(String((process.argv[2] ?? "").length));\n';

const probe = (id, text, expected) => ({
  id,
  script:
    "#!/usr/bin/env node\n" +
    'const { execFileSync } = require("node:child_process");\n' +
    "try {\n" +
    `  const out = execFileSync(process.execPath, [process.env.OMEGA_TOOL, ${JSON.stringify(text)}], { encoding: "utf8" });\n` +
    `  process.exit(out.trim() === ${JSON.stringify(expected)} ? 0 : 1);\n` +
    "} catch {\n" +
    "  process.exit(1);\n" +
    "}\n"
});
export const WORD_COUNT_PROBES = [
  probe("counts-five-words", "the quick brown fox jumps", "5"),
  probe("collapses-extra-spaces", "  two   words ", "2")
];

// 2. Three tools on one harness. Governed tools are source-only. This recipe's toolkit adapter
//    checks the admitted grant and runs that same source file when the agent calls it.
function runSourceHandler(source, workDir, name) {
  const file = join(workDir, `${name}.js`);
  writeFileSync(file, source);
  return ({ text }) => ({ words: Number(execFileSync(process.execPath, [file, text], { encoding: "utf8" })) });
}

export function defineWordCounters(harness, workDir) {
  // A draft: a handler and no probes. Callable while you develop it, never admitted, never granted.
  const draft = harness.defineTool({
    name: "word_count_draft",
    description: "Count the words in a text (unmeasured draft).",
    handler: ({ text }) => ({ words: text.trim().split(/\s+/).filter(Boolean).length })
  });
  // Governed: a source plus probes. call() and toGrant() refuse until admit() measures a gain.
  const governed = (name, source) => {
    const handle = harness.defineTool({
      name,
      description: "Count the words in a text.",
      inputSchemaProperties: { text: { type: "string" } },
      source,
      probes: WORD_COUNT_PROBES
    });
    const invoke = runSourceHandler(source, workDir, name);
    return {
      name: handle.name,
      get admitted() { return handle.admitted; },
      get decision() { return handle.decision; },
      admit: () => handle.admit(),
      toGrant: () => handle.toGrant(),
      async call(input) {
        if (!handle.admitted) return handle.call(input);
        handle.toGrant();
        return invoke(input);
      }
    };
  };
  return { draft, wordCount: governed("word_count", WORD_COUNT_SOURCE), buggy: governed("word_count_v0", BUGGY_WORD_COUNT_SOURCE) };
}

// 3. Measure. A call before admission is refused with `tool_not_admitted`. admit() returns the
//    decision, the receipt it rests on and the measured delta, and records the decision in the ledger.
export async function measure({ wordCount, buggy }) {
  const calledBeforeAdmit = await wordCount.call({ text: "one two" }).then(
    () => "ran",
    (error) => (isHarnessSdkError(error, "tool_not_admitted") ? "tool_not_admitted" : `threw ${error.message}`)
  );
  const admitted = await wordCount.admit();
  const refused = await buggy.admit();
  return { calledBeforeAdmit, admitted, refused };
}

// 4. A signed skill, and graduation. The skill is HMAC-signed with the key in env[SKILL_KEY_ENV] and
//    refused when that variable is empty. graduate() maps the agent process into a managed spec and
//    takes each grant from toGrant(), which throws for anything not admitted.
export const SKILL_KEY_ENV = "COOKBOOK20_SKILL_KEY";

export async function admitSignedSkill(harness) {
  const skill = harness.defineSkill({
    manifest: { name: "word-stats", version: "1.0.0", description: "Answer text-length questions with word_count." },
    signature: { keyEnv: SKILL_KEY_ENV }
  });
  return { skill, admission: await skill.admit() };
}

export function graduate(harness, { toolGrants, skillGrants }) {
  const agentProcess = harness.defineAgentProcess({
    name: "Word Stats",
    duty: "answer text-length questions",
    budget: { maxCostUsd: 0.5, maxTokens: 20000 },
    main: async () => "ok"
  });
  return createManagedAgentSpec(agentProcess.graduate({ accountId: "acct-demo", toolGrants, skillGrants }));
}

// 5. The agent. The admitted handle becomes an ordinary tool; its execute goes through handle.call(),
//    so the admission gate still applies inside the agent run.
export function asAgentTool(handle) {
  return tool({
    name: handle.name,
    description: "Count the words in a text.",
    inputSchema: { text: "string" },
    execute: ({ text }) => handle.call({ text })
  });
}

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-word-stats",
      turns: [
        { content: "", toolCalls: [{ id: "call_1", name: "word_count", arguments: { text: "the quick brown fox jumps" } }] },
        (request) => {
          const [result] = lastToolOutputs(request);
          return result.output.ok === false
            ? `I could not count the words: ${result.output.error}`
            : `That sentence has ${result.output.words} words.`;
        }
      ]
    },
    maxCalls: 3
  });
}

export async function askWordStats({ handle, model = createModel(), question = 'How many words are in "the quick brown fox jumps"?' }) {
  return runAgent(
    {
      name: "Word stats",
      instructions: "Answer text-length questions. Always call word_count; never count words yourself. Reply in one sentence.",
      model: model.id,
      tools: [asAgentTool(handle)]
    },
    question,
    { providers: [model], ...(isLive() ? { maxTurns: 1 } : {}) }
  );
}

// 6. The whole recipe on one durable harness. Returns what happened; the harness is stopped at the end.
export async function runMeasureBeforeTrust({ rootDir = tempDir("omega-cookbook-20-"), model } = {}) {
  const harness = await defineHarness({ name: "word-stats", rootDir, sandbox: "local" }).start();
  try {
    const tools = defineWordCounters(harness, tempDir("omega-cookbook-20-tools-"));
    const draftAdmit = await tools.draft.admit().then(
      () => "admitted",
      (error) => error.code
    );
    const measured = await measure(tools);
    const { skill, admission: skillAdmission } = await admitSignedSkill(harness);
    const spec = graduate(harness, { toolGrants: [tools.wordCount], skillGrants: [skill] });
    let buggyGrant = "granted";
    try {
      tools.buggy.toGrant();
    } catch (error) {
      buggyGrant = error.code;
    }
    const answer = await askWordStats({ handle: tools.wordCount, ...(model !== undefined ? { model } : {}) });
    return {
      rootDir,
      draft: { call: await tools.draft.call({ text: "three short words" }), admitted: tools.draft.admitted, admit: draftAdmit },
      ...measured,
      ledger: { size: harness.os.promotion.ledger.size(), chain: harness.os.promotion.ledger.verifyChain() },
      skillAdmission,
      spec,
      buggyGrant,
      answer
    };
  } finally {
    await harness.stop();
  }
}

if (isMain(import.meta.url)) {
  process.env[SKILL_KEY_ENV] ||= "cookbook-20-demo-key";
  const report = await runMeasureBeforeTrust();
  const { admitted, refused } = report;
  console.log(`draft    word_count_draft call=${JSON.stringify(report.draft.call)} admitted=${report.draft.admitted} admit()=${report.draft.admit}`);
  console.log(`measure  word_count call before admit=${report.calledBeforeAdmit}; admit -> ${admitted.decision.decision}, gained ${JSON.stringify(admitted.delta.newlyReached)}`);
  console.log(`measure  word_count_v0 admit -> ${refused.decision.decision}: ${refused.receipt.checks.at(-1).summary}`);
  console.log(`ledger   ${report.ledger.size} decisions in promotion/decisions.jsonl, chain valid=${report.ledger.chain.valid}`);
  console.log(`skill    word-stats: ${report.skillAdmission.reason}`);
  console.log(`graduate spec "${report.spec.id}" allowedTools=${JSON.stringify(report.spec.allowedTools)} allowedSkills=${JSON.stringify(report.spec.allowedSkills)}; word_count_v0.toGrant() -> ${report.buggyGrant}`);
  console.log(`agent    ${report.answer.content}`);
}
