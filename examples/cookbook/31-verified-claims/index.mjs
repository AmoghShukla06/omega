/**
 * Cookbook 31: verified claims. An agent reads a stale runbook and records what it says about a
 * service's config as claims. A claim starts unverified and no reader sees it. The harness runs a
 * check against the real config file for each claim; only a claim whose check passes is promoted to
 * durable memory, and only durable memory reaches the next session's briefing. When the config
 * changes, a re-check rolls the promotion back and the fact drops out again.
 *
 * Keyless by default: a scripted model plays the auditor. With OMEGA_LIVE_MODEL=<vendor>:<model>
 * (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI) the auditor runs on that model, capped at
 * three model calls. The checks never involve a model: they are local processes.
 *
 *     node examples/cookbook/31-verified-claims/index.mjs
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineHarness, runAgent, tool } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted, toolOutputs } from "@omega/core/testing";

// The service the claims are about. In production the config file already exists; here the recipe
// writes it to a temp dir. The runbook is out of date about the region.
export const SERVICE_CONFIG = { retries: 3, region: "eu-west-1", timeoutMs: 30000 };
export const RUNBOOK =
  "Billing service runbook (last edited 2025): it retries failed charges 3 times, runs in us-east-1, " +
  "and gives up on a charge after 30000 ms.";
export const SCOPE = { id: "workspace:acme", scope: "workspace", workspaceId: "acme" };

// 1. A file-backed harness. `rootDir` holds the memory event log (memory/events.jsonl) and the promotion
//    ledger (promotion/decisions.jsonl), where promotion decisions are recorded.
export async function startHarness(rootDir) {
  return defineHarness({ name: "config-auditor", rootDir, sandbox: "local" }).start();
}

// 2. The agent's only tool writes a `claim` event. A claim is unverified until promoted, and a memory
//    view hides unverified claims, so nothing the agent writes here is trusted yet.
export function createNoteClaimTool(harness) {
  return tool({
    name: "note_claim",
    description: "Record one claim about the billing service's config. Claims are checked before anyone relies on them.",
    inputSchema: {
      setting: { type: "string", enum: Object.keys(SERVICE_CONFIG) },
      value: { type: "string" },
      text: { type: "string" }
    },
    execute: ({ setting, value, text }) => {
      const event = harness.os.memory.append({
        kind: "claim",
        scope: SCOPE,
        producer: { id: "config-auditor", source: "tool" },
        content: { text, data: { setting, value } }
      });
      return { claimId: event.id, tier: harness.os.memory.effectiveTier(event.id) };
    }
  });
}

// 3. The model. The scripted auditor records three claims in one turn, one of them wrong (the
//    runbook's region), then answers. maxTurns: 1 keeps a run to two model calls, three at most.
export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-auditor",
      turns: [
        {
          content: "",
          toolCalls: [
            { id: "c1", name: "note_claim", arguments: { setting: "retries", value: "3", text: "The billing service retries a failed charge 3 times." } },
            { id: "c2", name: "note_claim", arguments: { setting: "region", value: "us-east-1", text: "The billing service runs in us-east-1." } },
            { id: "c3", name: "note_claim", arguments: { setting: "timeoutMs", value: "30000", text: "The billing service gives up on a charge after 30000 ms." } }
          ]
        },
        (request) => ({ content: `Recorded ${toolOutputs(request).length} claims from the runbook. None is verified yet.` })
      ]
    },
    maxCalls: 3
  });
}

export async function runAuditor({ harness, model = createModel() }) {
  return runAgent(
    {
      name: "Config auditor",
      instructions:
        "You turn runbooks into claims. Call note_claim once for every config setting the runbook states " +
        "(retries, region, timeoutMs), all in the same turn, with the value exactly as the runbook gives it. " +
        "Then reply in one sentence.",
      model: model.id,
      tools: [createNoteClaimTool(harness)]
    },
    RUNBOOK,
    { providers: [model], maxTurns: 1 }
  );
}

// 4. The check. It runs as its own process and reads the file as it is NOW, so a claim is judged by
//    the config, not by the agent or by this process. Exit 0 means the claim is true.
const CHECK_PROGRAM = [
  "const [file, setting, value] = process.argv.slice(1);",
  "const actual = String(JSON.parse(require('node:fs').readFileSync(file, 'utf8'))[setting]);",
  "if (actual !== value) { console.error(`${setting} is ${actual}, not ${value}`); process.exit(1); }"
].join("\n");

export function checkCommand(configFile, { setting, value }) {
  return [process.execPath, "-e", CHECK_PROGRAM, configFile, setting, value];
}

// 5. Verify every unverified claim: the reality harness runs the check under a ground-truth contract
//    and returns a receipt; the promotion kernel decides over the receipt (and records the decision in
//    the ledger); only a `promote` decision can be appended as a `promote` event.
export async function verifyClaims(harness, configFile) {
  const { os } = harness;
  const contract = os.contracts.createGroundTruthContract({
    subjectKind: "memory",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"]
  });
  const outcomes = [];
  for (const event of os.memory.list()) {
    if (event.kind !== "claim" || os.memory.effectiveTier(event.id) !== "unverified") continue;
    const receipt = await os.reality.verify({
      subject: { kind: "memory", id: event.id, metadata: { command: checkCommand(configFile, event.content.data) } },
      contract
    });
    const decision = os.promotion.decide({
      subject: { kind: "memory", id: event.id },
      producer: { id: event.producer.id },
      receipts: [receipt],
      contract
    });
    if (decision.decision === "promote") {
      os.memory.append({
        kind: "promote",
        scope: event.scope,
        producer: { id: "config-verifier", source: "runtime" },
        targetEventId: event.id,
        promotionDecision: decision,
        groundTruthReceiptRef: receipt.id
      });
    }
    outcomes.push({
      claimId: event.id,
      claim: event.content.text,
      receipt: receipt.status,
      why: receipt.checks[0]?.summary,
      decision: decision.decision,
      tier: os.memory.effectiveTier(event.id)
    });
  }
  return outcomes;
}

// 6. What the next session is told: a memory view over the scope. Views hide unverified claims by
//    default (includeUnverified: false), so only promoted facts appear.
export function verifiedFacts(harness) {
  return harness.defineMemoryView({ id: "billing-facts", scope: SCOPE }).entries();
}

// 7. Re-check durable facts when the config changes. A fact whose check now fails has its promotion
//    rolled back in the ledger, and the memory log derives `unverified` again at once.
export async function revalidate(harness, configFile) {
  const { os } = harness;
  const contract = os.contracts.createGroundTruthContract({
    subjectKind: "memory",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"]
  });
  const rolledBack = [];
  for (const fact of verifiedFacts(harness)) {
    const event = os.memory.getEvent(fact.eventId);
    const receipt = await os.reality.verify({
      subject: { kind: "memory", id: event.id, metadata: { command: checkCommand(configFile, event.content.data) } },
      contract
    });
    if (receipt.status === "passed") continue;
    os.promotion.rollback(fact.promotionDecisionId, { reason: `re-check failed: ${receipt.checks[0]?.summary}`, actor: "config-verifier" });
    rolledBack.push({ claim: fact.text, why: receipt.checks[0]?.summary, tier: os.memory.effectiveTier(event.id) });
  }
  return rolledBack;
}

if (isMain(import.meta.url)) {
  const dir = tempDir("omega-cookbook-31-");
  const configFile = join(dir, "billing-service.json");
  writeFileSync(configFile, JSON.stringify(SERVICE_CONFIG));
  const harness = await startHarness(join(dir, "harness"));

  const run = await runAuditor({ harness });
  console.log("agent:", run.content);
  console.log("visible before verification:", verifiedFacts(harness).length);

  for (const outcome of await verifyClaims(harness, configFile)) {
    const why = outcome.receipt === "passed" ? "" : `  (${outcome.why})`;
    console.log(`${outcome.receipt} -> ${outcome.decision} -> ${outcome.tier}: ${outcome.claim}${why}`);
  }
  console.log("next session is told:");
  for (const fact of verifiedFacts(harness)) console.log(`  - ${fact.text}`);

  writeFileSync(configFile, JSON.stringify({ ...SERVICE_CONFIG, retries: 5 }));
  for (const change of await revalidate(harness, configFile)) {
    console.log(`config changed, rolled back -> ${change.tier}: ${change.claim}  (${change.why})`);
  }
  console.log("next session is told:");
  for (const fact of verifiedFacts(harness)) console.log(`  - ${fact.text}`);
  if (run.usage) console.log("usage:", JSON.stringify(run.usage));
  await harness.stop();
}
