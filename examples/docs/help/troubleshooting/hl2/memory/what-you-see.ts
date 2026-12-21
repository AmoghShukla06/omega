// The library-side "What you see" blocks of the Memory troubleshooting page. Each case sets up one
// failure in a fresh temporary directory and prints what a caller gets. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decidePromotion, createGroundTruthContract, defineHarness } from "@omega/core";
import { createMemoryEventLog, createMemoryScopeRef, FileMemoryStore } from "@omega/memory";

const ADA = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;
type MemoryInput = Parameters<FileMemoryStore["put"]>[0];
const fact: MemoryInput = { content: "Deploys run on Fridays", scope: "workspace", workspaceId: "acme", tags: [], importance: 0.6 };

/** A store with two workspace records, one of which carries an envelope with no protocol tag. */
export async function poisonedStore(dir: string): Promise<string> {
  const file = join(dir, "memory.json");
  const store = new FileMemoryStore(file, { encryption: false }); // clear text, so the story can edit the file by hand
  await store.put(fact);
  await store.put({ ...fact, content: "Staging deploys first" });
  const doc = JSON.parse(readFileSync(file, "utf8"));
  doc.records[0].metadata = { ...doc.records[0].metadata, omegaTemporal: { validFrom: "2026-01-01T00:00:00.000Z" } };
  writeFileSync(file, JSON.stringify(doc));
  return file;
}

type Case = (dir: string) => Promise<string>;

export const CASES: Readonly<Record<string, Case>> = {
  "put-refused": async (dir) => {
    const { workspaceId: _workspace, ...rest } = fact;
    await new FileMemoryStore(join(dir, "memory.json")).put({ ...rest, scope: "user" });
    return "stored";
  },
  "search-misses": async (dir) => {
    const store = new FileMemoryStore(join(dir, "memory.json"));
    await store.put(fact);
    const hits = await store.search({ text: "deploys", scopes: ["workspace"] });
    return `search: ${hits.length} records; list: ${(await store.list()).length} record`;
  },
  "missing-text": async (dir) => {
    const store = new FileMemoryStore(join(dir, "memory.json"));
    await store.put(fact);
    const query = { scopes: ["workspace"], workspaceId: "acme" } as unknown as Parameters<typeof store.search>[0];
    return `${(await store.search(query)).length} records`;
  },
  temporal: async (dir) => {
    const store = new FileMemoryStore(await poisonedStore(dir), { encryption: false });
    return `${(await store.search({ text: "staging", scopes: ["workspace"], workspaceId: "acme" })).length} records`;
  },
  chain: async (dir) => {
    const filePath = join(dir, "events.jsonl");
    const log = createMemoryEventLog({ filePath });
    for (const text of ["one", "two", "three"]) log.append({ kind: "observe", scope: ADA, producer, content: { text } });
    const lines = readFileSync(filePath, "utf8").trimEnd().split("\n");
    writeFileSync(filePath, `${lines[0]}\n{"broken\n${lines[2]}\n`);
    const reopened = createMemoryEventLog({ filePath });
    const chain: { ok: boolean; checkedEvents: number; brokenAtSeq?: number; reason?: string } = reopened.verifyChain();
    const { ok, checkedEvents, brokenAtSeq, reason } = chain;
    const quarantined = reopened.loadReport()?.quarantined ?? [];
    return [
      JSON.stringify({ ok, checkedEvents, brokenAtSeq, reason }),
      JSON.stringify(quarantined.map(({ line, code }) => ({ line, code })))
    ].join("\n");
  },
  "not-promoting": async () => {
    const log = createMemoryEventLog();
    const claim = log.append({ kind: "claim", scope: ADA, producer, content: { text: "Charges retry 3 times." } });
    const contract = createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"] });
    const decision = decidePromotion({ subject: { kind: "memory", id: claim.id }, producer: { id: "desk" }, receipts: [], contract });
    log.append({ kind: "promote", scope: ADA, producer: { id: "x", source: "runtime" }, targetEventId: claim.id, promotionDecision: decision });
    return "promoted";
  },
  "process-memory": async (dir) => {
    const harness = await defineHarness({ name: "notes", rootDir: join(dir, "state"), sandboxOptions: { baseDir: dir }, sandbox: "local" }).start();
    try {
      const noter = harness.defineAgentProcess({
        name: "noter",
        main: async (ctx) => {
          const seen = ctx.memory.read().length;
          ctx.memory.append({ text: "the build cache lives in .cache/" });
          return seen;
        }
      });
      const first = await noter.start();
      const second = await noter.start();
      return `first run saw ${first.value} notes; second run saw ${second.value} notes`;
    } finally {
      await harness.stop();
    }
  }
};

export async function main(name = "put-refused"): Promise<string> {
  const run = CASES[name];
  if (run === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-memory-errors-")));
  try {
    return await run(dir);
  } catch (error) {
    const { name: kind, message } = error as Error;
    return `${kind}: ${message}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
