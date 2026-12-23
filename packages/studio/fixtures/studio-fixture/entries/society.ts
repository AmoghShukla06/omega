// Omega Studio fixture entry `society` (one file per entry in the Studio fixture project): a society tree.
//
//   Recommend one widget vendor     root: reads what its two teams hand back, recommends one vendor
//   ├─ Research vendor Acme          a team: collect the quote, check it against the catalog
//   ├─ Research vendor Bolt          a team: the same for Bolt
//   └─ Resolve the unmet goal ...    grown: the root's first pick (the cheapest) misses the deadline, the check
//                                    rejects it, and the tree grows a helper society that fixes it
//
// Every node forms its society by role bidding: a scripted bidding model (createFakeBiddingModel, a fixed score
// table: deterministic) scores each candidate for each role, and the runtime fills each role with its best bid. Ada,
// Ben, Cy and Dee are the candidates; Dee never wins a role. The planner and the workers are scripted models
// (deterministic, keyless); each worker answer takes STEP_MS so the society visibly evolves while the run executes,
// also on a page that attaches as a cold omega dev on a busy machine answers. A test that watches no clock passes a
// shorter `stepMs` as input.
import { scriptedModel, createFakeBiddingModel } from "@omega/core/testing";
import { defineStudioEntry } from "@omega/studio-protocol";

export const STEP_MS = 350;
export const ROOT_GOAL = "Recommend one widget vendor that can deliver within the deadline";
export const QUOTES: Readonly<Record<string, { readonly unitUsd: number; readonly leadDays: number }>> = {
  Acme: { unitUsd: 12.5, leadDays: 9 },
  Bolt: { unitUsd: 11, leadDays: 21 }
};
export const CANDIDATES = [
  { id: "ada", name: "Ada", capabilities: "general assistant" },
  { id: "ben", name: "Ben", capabilities: "general assistant" },
  { id: "cy", name: "Cy", capabilities: "general assistant" },
  { id: "dee", name: "Dee", capabilities: "general assistant" }
];
/** The bidding model's score table ("<role>::<candidate>"): Cy researches, Ada implements, Ben critiques. */
export const BIDS = {
  scores: {
    "researcher::cy": 94, "researcher::ada": 30, "researcher::ben": 22, "researcher::dee": 41,
    "implementer::ada": 81, "implementer::cy": 35, "implementer::ben": 18, "implementer::dee": 37,
    "critic::ben": 88, "critic::ada": 25, "critic::cy": 12
  },
  defaultScore: 10,
  abstain: ["critic::dee"]
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const charter = (goal: string, depthRemaining: number) => ({
  goal, successCriteria: [goal], budget: { steps: 4, depthRemaining }, authorityScope: ["execute", "decompose", "delegate"]
});

/** The planner: a team collects and checks one quote; any other node tabulates the quotes and recommends one. */
function plan(goal: string) {
  const vendor = /^Research vendor (\w+)/.exec(goal)?.[1];
  const subtasks = vendor === undefined
    ? [
      { id: "subtask-1", objective: "Tabulate every vendor quote", role: "explore", dependsOn: [], successCriterion: "one QUOTE line per vendor" },
      { id: "subtask-2", objective: `Recommend one vendor. Goal: ${goal}`, role: "review", dependsOn: ["subtask-1"], successCriterion: "a RECOMMEND line" }
    ]
    : [
      { id: "subtask-1", objective: `Collect the quote from ${vendor}`, role: "explore", dependsOn: [], successCriterion: `a QUOTE line for ${vendor}` },
      { id: "subtask-2", objective: `Check the ${vendor} quote`, role: "review", dependsOn: ["subtask-1"], successCriterion: `a CHECKED line for ${vendor}` }
    ];
  return { mode: "society", rationale: "gather, then decide", subtasks };
}

const quoteLine = (vendor: string) => `QUOTE ${vendor} unit=$${QUOTES[vendor]!.unitUsd.toFixed(2)} lead=${QUOTES[vendor]!.leadDays}d`;
const quotesIn = (text: string) => [...new Map([...text.matchAll(/QUOTE (\w+) unit=\$([\d.]+) lead=(\d+)d/g)]
  .map((match) => [match[1]!, { vendor: match[1]!, unitUsd: Number(match[2]), leadDays: Number(match[3]) }])).values()];

/** A worker's answer to one subtask. The recommender picks the cheapest until a failed check reaches it in its goal. */
function work(objective: string, context: string, deadline: number): string {
  let match: RegExpExecArray | null;
  if ((match = /^Collect the quote from (\w+)/.exec(objective)) !== null) return quoteLine(match[1]!);
  if ((match = /^Check the (\w+) quote/.exec(objective)) !== null) return `CHECKED ${match[1]} matches the catalog`;
  if (objective.startsWith("Tabulate every vendor quote")) {
    const seen = quotesIn(context);
    return (seen.length > 0 ? seen.map((quote) => quote.vendor) : Object.keys(QUOTES)).map(quoteLine).join("\n");
  }
  if (objective.startsWith("Recommend one vendor")) {
    const told = /verification failed/.test(objective);
    const pick = quotesIn(context).filter((quote) => !told || quote.leadDays <= deadline).sort((a, b) => a.unitUsd - b.unitUsd)[0];
    return pick === undefined ? "NO VENDOR FITS" : `RECOMMEND ${pick.vendor} unit=$${pick.unitUsd.toFixed(2)} lead=${pick.leadDays}d`;
  }
  return "ACK";
}

/** Core hands society members content parts (W-C3b), not only strings: a message's content is `string | ContentPart[]`. */
type Content = string | ReadonlyArray<{ readonly type: string; readonly text?: string }>;
type Request = { readonly messages: ReadonlyArray<{ readonly role: string; readonly content: Content }> };
/** A message's text, whichever content shape core sent. */
const textOf = (content: Content): string => typeof content === "string"
  ? content
  : content.flatMap((part) => part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
/** The content shapes the scripted workers were handed, so a test can prove which path ran. */
export const MEMBER_CONTENT_SHAPES = new Set<"string" | "parts">();

export const society = defineStudioEntry({
  kind: "society",
  name: "Vendor choice",
  description: "Teams research two vendors and a society recommends one (scripted bidding, planner and workers: deterministic).",
  run: async (input, { runSociety }) => {
    const deadline = typeof input.deadlineDays === "number" ? input.deadlineDays : 14;
    const stepMs = typeof input.stepMs === "number" ? input.stepMs : STEP_MS;
    const planner = scriptedModel({
      id: "society-planner-scripted",
      turns: Array.from({ length: 16 }, () => (request: Request) => JSON.stringify(plan(/^Society goal: (.*)$/m.exec(textOf(request.messages.at(-1)!.content))![1]!)))
    });
    const workers = scriptedModel({
      id: "society-workers-scripted",
      turns: Array.from({ length: 32 }, () => async (request: Request) => {
        await sleep(stepMs);
        const user = request.messages.find((message) => message.role === "user")!;
        MEMBER_CONTENT_SHAPES.add(typeof user.content === "string" ? "string" : "parts");
        const [objective = "", ...rest] = textOf(user.content).split("\n");
        return work(objective, rest.join("\n"), deadline);
      })
    });
    const verifyNode = async ({ goal, artifact }: { readonly goal: string; readonly artifact: string }) => {
      const vendor = /^Research vendor (\w+)/.exec(goal)?.[1];
      if (vendor !== undefined) return artifact.includes(`QUOTE ${vendor} `) ? { ok: true } : { ok: false, reason: `no QUOTE for ${vendor}` };
      const last = [...artifact.matchAll(/RECOMMEND (\w+) unit=\$[\d.]+ lead=(\d+)d/g)].at(-1);
      if (last === undefined) return { ok: false, reason: "no RECOMMEND line" };
      return Number(last[2]) <= deadline ? { ok: true } : { ok: false, reason: `${last[1]} lead time ${last[2]}d misses the ${deadline}-day deadline` };
    };
    let nextId = 0;
    return runSociety(charter(ROOT_GOAL, 2), CANDIDATES, { societyId: "vendor-choice" }, {
      runId: "vendor-choice",
      idGen: () => `team-${++nextId}`,
      maxWallClockMs: 60_000,
      initialSubSocietyCharters: Object.keys(QUOTES).map((vendor) => charter(`Research vendor ${vendor}`, 1)),
      verifyNode,
      runtimeOptions: {
        decompositionProvider: planner, workerProvider: workers, maxPeerRounds: 0,
        roleBiddingModel: createFakeBiddingModel(BIDS), roleBiddingModelId: "society-bidder-scripted"
      }
    });
  }
});
