# Store only verified claims
<!-- page: type=how-to status=ready backed-by=examples/cookbook/31-verified-claims applies-to=sdk -->

Let an agent record claims, then check their structured values before promoting them for a later session.

## When to use

- **An agent reads sources that may be out of date** ([steps](#steps)).
- **Later sessions should hide unpromoted claims** ([Show the next session promoted claims](#show-the-next-session-promoted-claims)).
- **A changed source must reopen its claims** ([Re-check when the source changes](#re-check-when-the-source-changes)).

## When not to use

- **A person should decide, not a check** ([Review team memory](review-team-memory.md)).
- **Facts only expire with time** ([Expire stale facts](expire-stale-facts.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Truth and promotion](../../memory/truth-and-promotion.md) first: truth tiers, [receipts](../../reference/glossary.md#receipt) and promotion decisions.
- No API key. The recipe runs a scripted model; the checks do not call a model.

## Steps

<!-- steps -->
### Start the governed runtime

Claims live on the [memory event log](../../reference/glossary.md#memory-event-log) of the governed runtime. [`rootDir`](../../orchestration/governed-processes-options.md#where-state-lives-rootdir-and-planes) holds that log and the promotion ledger, which records the events and promotion decisions. Above it are the recipe's inputs: the config the claims are about, an out-of-date runbook, and the workspace `SCOPE` for the claims.

<details><summary>Imports</summary>

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L14-L18 -->
```js
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineHarness, runAgent, tool } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted, toolOutputs } from "@omega/core/testing";
```

</details>

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L20-L32 -->
```js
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
```

### Let the agent record claims

The agent's only tool appends a `claim` event. Every content event starts `unverified`, which `effectiveTier` reports, so nothing the agent writes here is trusted at this stage.

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L34-L55 -->
```js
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
```

### Write the check

A check is a command. This one runs as its own process and reads the config file. Exit code 0 means the config value for the agent-supplied `data.setting`, converted to a string, matches the agent-supplied `data.value`.

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L95-L105 -->
```js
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
```

### Verify, decide, promote

For each unverified claim, `os.reality.verify` runs the check under a contract and returns a ground-truth receipt. The contract accepts, for a `memory` subject, only an `execution` check from a `strong` verifier: see [Contract input](../../memory/truth-and-promotion.md#contract-input). `os.promotion.decide` turns the receipt into a decision and records it in the ledger. If the decision is `promote`, the recipe appends a `promote` event that makes the whole claim event `durable`, including the agent-supplied `content.text` that the command does not check.

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L107-L150 -->
```js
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
```

### Show the next session promoted claims

A memory view over the scope is what a later session reads. It hides unpromoted `claim` events unless you set [`includeUnverified`](../../orchestration/governed-processes-options.md#unverified-claims-includeunverified). The briefing displays the promoted claim's prose even if it disagrees with the config.

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L152-L156 -->
```js
// 6. What the next session is told: a memory view over the scope. Views hide unverified claims by
//    default (includeUnverified: false), so only promoted facts appear.
export function verifiedFacts(harness) {
  return harness.defineMemoryView({ id: "billing-facts", scope: SCOPE }).entries();
}
```

### Re-check when the source changes

Run the checks again when the config changes. A claim whose structured value fails the re-check has its promotion rolled back in the ledger, and the log derives `unverified` for it at once.

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L158-L179 -->
```js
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
```
<!-- /steps -->

<details><summary>Source</summary>

A content event is `durable` only while a `promote` event points at it whose decision allows promotion and is still effective in the ledger; otherwise it is `unverified` (`packages/memory/src/event-log/event-log.ts:368-374`, `packages/memory/src/event-log/event-log.ts:530-544`). Appending a `promote` event without such a decision throws (`packages/memory/src/event-log/event-log.ts:582-605`). `decide` records every decision and `rollback` appends a superseding one (`packages/core/src/harness-os/runtime/types.ts:425-443`). A verifier whose kind the contract does not allow, or whose tier is below the required one, is refused (`packages/memory/src/contracts.ts:736-741`). A view's `includeUnverified` defaults to `false` (`packages/core/src/harness-os/sdk/define-memory-view.ts:79`). `defineHarness` is exported by `@omega/sdk` (`packages/sdk/src/index.ts:27-28`).

</details>

## Check that it works

<!-- verified-by: examples/cookbook/31-verified-claims/index.test.mjs -->
```bash
node examples/cookbook/31-verified-claims/index.mjs
```

<!-- output-of: node examples/cookbook/31-verified-claims/index.mjs -->
```text
agent: Recorded 3 claims from the runbook. None is verified yet.
visible before verification: 0
passed -> promote -> durable: The billing service retries a failed charge 3 times.
failed -> reject -> unverified: The billing service runs in us-east-1.  (nonzero_exit: exit 1 (exited): region is eu-west-1, not us-east-1)
passed -> promote -> durable: The billing service gives up on a charge after 30000 ms.
next session is told:
  - The billing service retries a failed charge 3 times.
  - The billing service gives up on a charge after 30000 ms.
config changed, rolled back -> unverified: The billing service retries a failed charge 3 times.  (nonzero_exit: exit 1 (exited): retries is 5, not 3)
next session is told:
  - The billing service gives up on a charge after 30000 ms.
```

The runbook's region is out of date, so its check fails, the decision is `reject`, and that claim does not reach the briefing. Then `retries` changes in the file, and the re-check rolls back that claim's promotion. The recipe's test also shows that the log refuses a `promote` event whose decision the ledger did not grant, and includes reopening the recorded memory and promotion state.

## Variations

### Verify and promote in one call

`harness.os.promoteMemoryVerified({ eventId, producer, verifyCommand })` runs the command, decides and appends the `promote` event in one call. On a failing check it throws, and the claim stays `unverified`.

<details><summary>Source</summary>

`promoteMemoryVerified` is documented at `packages/core/src/harness-os/runtime/types.ts:529-536`. The recipe's test calls it with a passing and a failing command (`examples/cookbook/31-verified-claims/index.test.mjs:148-164`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A check proves only what its command tests. A command that exits 0 every time promotes every claim.
> - Nothing re-checks a fact by itself. Call your re-check when the source changes, or on a schedule.
> - A memory view filters only `claim` events. An `observe` or `lesson` event is shown without verification.

<details><summary>Source</summary>

A view skips an unverified event only when its kind is `claim` (`packages/memory/src/event-log/translator.ts:141-148`).

</details>

## If something goes wrong

- `MEV_DECISION_NOT_PROMOTING` or `MEV_DECISION_NOT_EFFECTIVE` from `append`: the decision is not a `promote`, or the ledger did not grant it. Decide through `os.promotion.decide`. See [How it behaves under failure](../../memory/truth-and-promotion.md#how-it-behaves-under-failure).
- [`MemoryEventLogError: MemoryEvent promote requires a PromotionDecision that allows promotion.`](../../help/troubleshooting/memory.md#memoryeventlogerror-memoryevent-promote-requires-a-promotiondecision-that-allows-promotion): the full error, its cause and its fix.

## Related

<!-- cards -->
- [Cookbook 31: Verified claims](../../../../examples/cookbook/31-verified-claims/README.md): the recipe these steps come from.
- [Truth and promotion](../../memory/truth-and-promotion.md): tiers, receipts, decisions and rollback.
- [Event log](../../memory/event-log.md): the hash-chained log the claims live on.
- [Review team memory](review-team-memory.md): a person, not a check, approves what the team keeps.
<!-- /cards -->
