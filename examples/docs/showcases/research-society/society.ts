// The research society, end to end. A planner splits the question into facets; an elastic crew
// runs one researcher per open facet, in parallel; every new claim is checked; the reviewer
// accepts or challenges each facet, and only the facets it does not accept run again. The
// verified findings then become a knowledge graph and a report that cites them.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryForgedToolStore,
  InMemoryTraceSink,
  defineHarness,
  runElasticSociety,
  type HarnessHandle,
  type ModelProvider
} from "@omega/core";
import { createClaimDesk, type ClaimOutcome } from "./claims.ts";
import { planFacets, research } from "./crew.ts";
import { buildGraph, findingsFor } from "./graph.ts";
import { liveProvider } from "./live-model.ts";
import { describeRun } from "./print.ts";
import { writeReport } from "./report.ts";
import { createReviewGate, type Verdict } from "./review.ts";
import { SOURCES } from "./sources.ts";

export const QUESTION =
  "Should Norhaven Transit move the Harbour depot's buses to battery power?";

export interface Round {
  readonly round: number;
  readonly members: readonly string[];
  readonly claims: readonly ClaimOutcome[];
  readonly sharedTools: readonly string[];
  verdicts: readonly Verdict[];
  reopened: readonly string[];
}

export async function runResearchSociety(
  provider: ModelProvider,
  dir: string,
  question = QUESTION
) {
  const harness = await defineHarness({
    name: "research-society",
    rootDir: join(dir, "harness"), // (1)
    sandboxOptions: { baseDir: join(dir, "sandboxes") },
    sandbox: "local"
  }).start();
  try {
    return await investigate(harness, provider, dir, question);
  } finally {
    await harness.stop();
  }
}

async function investigate(
  harness: HarnessHandle,
  provider: ModelProvider,
  dir: string,
  question: string
) {
  const pagesFile = join(dir, "pages.json");
  writeFileSync(pagesFile, JSON.stringify(SOURCES)); // (1)
  const claims = createClaimDesk(harness, pagesFile);
  const tools = new InMemoryForgedToolStore();
  const trace = new InMemoryTraceSink();
  const parts = { provider, harness, claims, tools, trace };

  const facets = await planFacets(provider, question);
  const gate = createReviewGate({ provider, question, facets, claims });
  const rounds: Round[] = [];
  const stop = new AbortController();
  const society = await runElasticSociety({
    decomposeParallel: async (_feedback, round) => { // (2)
      const open = gate.open();
      return facets
        .filter((facet) => round === 1 || open.has(facet.id))
        .map((facet) => ({
          id: facet.id,
          subtask: round === 1
            ? facet.question
            : `${facet.question}\nYour findings were not accepted: ${open.get(facet.id)}`
        }));
    },
    solveMember: (unit) => research(unit, parts), // (3)
    collaborate: async (results, _feedback, round) => { // (4)
      rounds.push({
        round,
        members: results.map((result) => result.unit.id),
        claims: await claims.checkNewClaims(),
        sharedTools: tools.load().map((record) => record.name),
        verdicts: [],
        reopened: []
      });
    },
    verify: async () => { // (5)
      const verdict = await gate.verify();
      const current = rounds.at(-1)!;
      current.verdicts = gate.verdicts();
      current.reopened = [...gate.open().keys()];
      if (!verdict.passed && rounds.length >= 3) stop.abort();
      return verdict;
    },
    maxMembers: 5,
    signal: stop.signal,
    deadlineMs: Date.now() + 15 * 60_000
  });

  const findings = claims.verifiedClaims();
  const graph = await buildGraph(findings); // (1)
  const reach = await findingsFor(graph.records, "What does the Harbour depot depend on?");
  const report = await writeReport(provider, question, findings, graph.edges); // (2)
  const ledger = harness.os.promotion.ledger; // (3)
  const decisions = ledger.list().map((entry) => entry.decision);
  const chainValid = ledger.verifyChain().valid;
  return {
    question, facets, rounds, society, findings, graph, reach, report, decisions, chainValid, trace
  };
}

export type SocietyRun = Awaited<ReturnType<typeof runResearchSociety>>;

/** Run the society once in a temporary directory and print what it did. */
export async function main(provider: ModelProvider = liveProvider()) {
  const dir = mkdtempSync(join(tmpdir(), "research-society-"));
  try {
    const run = await runResearchSociety(provider, dir);
    for (const line of describeRun(run)) console.log(line);
    return run;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
