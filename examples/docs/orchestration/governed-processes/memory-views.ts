// Governed processes: memory views. Write to the harness's memory event log, promote one claim
// after a check passes, and read the scope through a view: unverified claims stay hidden.
import { join } from "node:path";
import { createMemoryScopeRef, defineHarness, type MemoryContextEntry } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

const ACME = createMemoryScopeRef({
  id: "workspace:acme",
  scope: "workspace",
  workspaceId: "acme"
});
const producer = { id: "billing-agent", source: "tool" } as const;

const show = (entry: MemoryContextEntry) => {
  const facts = [entry.kind, entry.tier, ...entry.labels.map((label) => `label ${label}`)];
  return `${entry.text} (${facts.join(", ")})`;
};

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "billing-desk",
    rootDir: join(root, "state"),
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const { os } = harness;

  const note = (kind: "observe" | "claim", text: string) =>
    os.memory.append({ kind, scope: ACME, producer, content: { text } }); // (1)
  note("observe", "Invoices go out on the 1st.");
  const retries = note("claim", "Charges retry 3 times.");
  note("claim", "Billing runs in us-east-1.");

  const contract = os.contracts.createGroundTruthContract({
    subjectKind: "memory",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"]
  });
  const check = [process.execPath, "-e", "process.exit(0)"]; // stands in for a real check
  const receipt = await os.reality.verify({ // (2)
    subject: { kind: "memory", id: retries.id, metadata: { command: check } },
    contract
  });
  const decision = os.promotion.decide({ // (3)
    subject: { kind: "memory", id: retries.id },
    producer: { id: producer.id },
    receipts: [receipt],
    contract
  });
  os.memory.append({
    kind: "promote",
    scope: ACME,
    producer: { id: "billing-verifier", source: "runtime" },
    targetEventId: retries.id,
    promotionDecision: decision,
    groundTruthReceiptRef: receipt.id
  });

  const trusted = harness.defineMemoryView({ id: "billing-facts", scope: ACME }).entries(); // (4)
  const review = harness
    .defineMemoryView({ id: "billing-review", scope: ACME, includeUnverified: true })
    .entries();
  for (const entry of trusted) console.log(`facts:  ${show(entry)}`);
  for (const entry of review) console.log(`review: ${show(entry)}`);
  await harness.stop();
  return { decision, trusted, review };
}

if (process.argv[1] === import.meta.filename) await main();
