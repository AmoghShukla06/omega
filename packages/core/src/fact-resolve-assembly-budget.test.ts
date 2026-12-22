// F1: C+ assembled mode under a token budget. With factResolve on, fact resolution runs before the
// pack is budgeted, the resolved-facts section's tokens are reserved (capped at a share of the token budget),
// cited records are kept in the pack, a section that does not fit its share is trimmed group by group before it
// is dropped, the newest-wins contract wording appears only with the section, and an agent spec's factResolve
// reaches assembly through the runtime. Synthetic data only; ids and clocks are pinned so the pins are exact.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, ContextPack, MemoryRecord, ModelRequest, RuntimeContext } from "./types.js";

const PINS: Record<string, string> = {
  // Re-pinned on next-core-10 e9330b89 after search, context-pack, and planner changes; write/ingest pins stay byte-identical.
  // Re-pinned: recordTimes is off by default (no t= rows or t= legend in the pack).
  // Re-pinned for #627 RUNTIME_DEFAULT_RECALL.limit bump (10 -> 12).
  optionsAbsent: "e606d57c15c033e4bcd338352d9dab81fd1226dad770361db2f9a97f7a3c6c30",
  // Re-pinned for the cplay conflict/cardinality contract and resolved memory header wording; optionsAbsent stays byte-identical.
  // Re-pinned on next-core-10 e9330b89 after search, context-pack, and planner changes; write/ingest pins stay byte-identical.
  // Re-pinned: recordTimes is off by default (no t= rows or t= legend in the pack).
  largeBudgetOptionsOn: "8d7a107c9f2a0a565f555ae347b65f50b57b6c642f4e46fc2bfc042913fe0ea0"
};

const DAY = "2026-11-30T09:00:00.000Z";
const NEWEST_WINS = "For same-key, same-source updates, the newest record is current";
const NEWER_WRITE_ALONE = "A newer write alone does not settle conflicting facts.";

let uuidCounter = 0;
beforeEach(() => {
  uuidCounter = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(DAY));
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
    uuidCounter += 1;
    return `00000000-0000-4000-8000-${uuidCounter.toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function stable(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
}

function pin(name: string, value: unknown): void {
  const actual = createHash("sha256").update(stable(value)).digest("hex");
  if (process.env.CPLUS_PRINT_PINS === "1") console.log(`PIN ${name} ${actual}`);
  expect.soft(actual, name).toBe(PINS[name]);
}

/** Default recall profile (budget-first under a finite budget): the agent's policy sets no ranking. */
function agentWith(memory: Record<string, unknown> = {}): AgentSpec {
  return {
    id: "f1-budget-agent",
    name: "F1 budget agent",
    instructions: "Answer from memory.",
    model: "stub-reader",
    memory: { enabled: true, scopes: ["user"], writeUserMessages: false, writeAssistantMessages: false, ...memory }
  } as AgentSpec;
}

function contextFor(agent: AgentSpec): RuntimeContext {
  return { runId: "run-f1", traceId: "trace-f1", sessionId: "sess-f1", userId: "u1", agent };
}

type ExtractInput = { readonly records: readonly { readonly id: string; readonly content: string }[] };

/** Deterministic extractor double: one claim per record shaped "<Subject> (was|is) located in <City>." */
function stationExtractor() {
  return vi.fn(({ records }: ExtractInput) => ({
    model: "stub-t0",
    claims: records.flatMap((record) => {
      const match = /^(Station \w+) (?:was|is) located in ([^.]+)\./.exec(record.content);
      return match === null ? [] : [{ recordId: record.id, subject: match[1]!, attribute: "location", value: match[2]! }];
    })
  }));
}

const STATIONS = ["Alder", "Birch", "Cedar", "Dogwood", "Elm", "Fir", "Ginkgo", "Hazel", "Juniper", "Larch", "Maple", "Oak"];

/** Two same-source records per station (older, then newer), each a minute apart, ingest sequence on. */
async function seedStations(): Promise<{ memory: InMemoryMemoryStore; newer: Map<string, MemoryRecord> }> {
  const memory = new InMemoryMemoryStore({ embedder: null, selector: null, lexical: true, ingestSeq: true });
  const newer = new Map<string, MemoryRecord>();
  let minute = 0;
  for (const [index, name] of STATIONS.entries()) {
    vi.setSystemTime(new Date(Date.parse(DAY) + (minute += 1) * 60_000));
    await memory.put({ scope: "user", ownerId: "u1", content: `Station ${name} was located in Old Quarter ${index + 1}.`, tags: [], importance: 0.5 });
  }
  for (const [index, name] of STATIONS.entries()) {
    vi.setSystemTime(new Date(Date.parse(DAY) + (minute += 1) * 60_000));
    newer.set(name, await memory.put({ scope: "user", ownerId: "u1", content: `Station ${name} is located in New Harbor ${index + 1}.`, tags: [], importance: 0.5 }));
  }
  vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
  return { memory, newer };
}

async function assemble(memory: InMemoryMemoryStore, input: string, options?: ContextAssemblyOptions, memoryPolicy: Record<string, unknown> = {}): Promise<ContextPack> {
  const agent = agentWith(memoryPolicy);
  return assembleContextPack({ memory, agent, context: contextFor(agent), input: { input, userId: "u1" }, ...(options === undefined ? {} : { options }) });
}

/** The value-free count of resolved groups the budget dropped (absent when none were dropped). */
function trimmedOf(pack: ContextPack): number | undefined {
  return (pack as ContextPack & { readonly resolvedFactsTrimmed?: number }).resolvedFactsTrimmed;
}

const STATION_QUESTION = "Where is Station Alder located?";

describe("F1: resolved facts kept under a token budget (factResolve on)", () => {
  it("a budget where the whole section is dropped keeps a trimmed section with the question's subject, within the budget", async () => {
    const { memory, newer } = await seedStations();
    const extractor = stationExtractor();
    const budget = 1400;
    const pack = await assemble(memory, STATION_QUESTION, { factResolve: true, factResolveExtractor: extractor, tokenBudget: budget });
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(pack.resolvedFactsOmitted).toBeUndefined();
    expect(pack.resolvedFacts).toContain(`Station Alder | location — current: New Harbor 1 (newest; [mem:${newer.get("Alder")!.id}]`);
    expect(trimmedOf(pack)).toBeGreaterThan(0);
    expect(pack.tokenBudget).toBe(budget);
    expect(pack.totalEstimatedTokens).toBeLessThanOrEqual(budget);
    expect(Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4)).toBeLessThanOrEqual(budget);
    // The section stays within its default share (25% of the budget).
    expect(Math.ceil((pack.resolvedFacts!.length + 1) / 4)).toBeLessThanOrEqual(Math.floor(budget * 0.25));
    // The record the section cites as current is in the pack.
    expect(pack.entries.map(({ record }) => record.id)).toContain(newer.get("Alder")!.id);
    expect(renderContextPack(pack)).toContain(NEWEST_WINS);
  });

  it("budget-first with no maxEntries: the record the resolution cites as current is promoted into the pack", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, lexical: true, ingestSeq: true, clock: () => DAY });
    // Short older updates rank first (BM25 length norm); the long newest update ranks below them.
    for (const city of ["Oren", "Brava", "Seln", "Talis", "Lumen", "Kestrel", "Vaelor", "Nera", "Daro", "Mire"]) {
      await memory.put({ scope: "user", ownerId: "u1", content: `Corin lives in ${city}.`, tags: [], importance: 0.5 });
    }
    const newest = await memory.put({ scope: "user", ownerId: "u1", content: "Corin currently lives in North Upper Meridian Harbor District, close to the old ferry terminal and the long eastern market street.", tags: [], importance: 0.5 });
    for (let i = 0; i < 20; i += 1) {
      await memory.put({ scope: "user", ownerId: "u1", content: `Resident ${i} lives in District ${i}.`, tags: [], importance: 0.5 });
    }
    const extractor = vi.fn(({ records }: ExtractInput) => ({
      claims: records.flatMap((record) => {
        const match = /^Corin (?:currently )?lives in ([^.,]+)/.exec(record.content);
        return match === null ? [] : [{ recordId: record.id, subject: "Corin", attribute: "city", value: match[1]! }];
      })
    }));
    const pack = await assemble(memory, "Where does Corin live?", { factResolve: true, factResolveExtractor: extractor, tokenBudget: 1000 });
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(pack.entries.map(({ record }) => record.id)).toContain(newest.id);
    expect(pack.resolvedFacts).toContain(`current: North Upper Meridian Harbor District (newest; [mem:${newest.id}]`);
    expect(pack.totalEstimatedTokens).toBeLessThanOrEqual(1000);
  });

  it("the newest-wins contract wording is absent when the resolved-facts section is dropped", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, lexical: true, ingestSeq: true });
    const notes: MemoryRecord[] = [];
    for (let i = 0; i < 4; i += 1) {
      vi.setSystemTime(new Date(Date.parse(DAY) + (i + 1) * 60_000));
      const status = `phase ${i + 1} ${"of the riverside survey covering the northern levee, the pump houses and the old canal locks, with every gauge read twice ".repeat(2).trim()}`;
      notes.push(await memory.put({ scope: "user", ownerId: "u1", content: `Project Alder status: ${status}.`, tags: [], importance: 0.5 }));
    }
    vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
    const extractor = vi.fn(({ records }: ExtractInput) => ({
      claims: records.flatMap((record) => {
        const match = /^Project Alder status: (.+)\.$/.exec(record.content);
        return match === null ? [] : [{ recordId: record.id, subject: "Project Alder", attribute: "status", value: match[1]! }];
      })
    }));
    const pack = await assemble(memory, "What is the status of Project Alder?", { factResolve: true, factResolveExtractor: extractor, tokenBudget: 900 });
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(pack.resolvedFacts).toBeUndefined();
    expect(pack.resolvedFactsOmitted).toBe("budget");
    const rendered = renderContextPack(pack);
    expect(rendered).toContain("Memory answer contract");
    expect(rendered).not.toContain(NEWEST_WINS);
    expect(rendered).toContain(NEWER_WRITE_ALONE);
    expect(notes).toHaveLength(4);
  });

  it("an agent spec with retrieval factResolve true produces resolved facts through the runtime (the agent's model resolves them)", async () => {
    const { memory, newer } = await seedStations();
    const answerRequests: ModelRequest[] = [];
    const extractRequests: ModelRequest[] = [];
    const provider = functionModel({
      id: "stub-reader",
      respond: (request) => {
        const text = request.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
        if (text.includes("Extract every claim from RECORDS")) {
          extractRequests.push(request);
          const payload = JSON.parse(text.slice(text.indexOf("{\"question\""))) as { records: { recordId: string; content: string }[] };
          return JSON.stringify({
            claims: payload.records.flatMap((record) => {
              const match = /^(Station \w+) (?:was|is) located in ([^.]+)\./.exec(record.content);
              return match === null ? [] : [{ recordId: record.recordId, subject: match[1]!, attribute: "location", value: match[2]! }];
            })
          });
        }
        answerRequests.push(request);
        return "New Harbor 1.";
      }
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), memory });
    const agent = agentWith({ retrieval: { factResolve: true } });
    const output = await runtime.run(agent, { input: STATION_QUESTION, userId: "u1", sessionId: "sess-f1" });
    expect(output.content).toBe("New Harbor 1.");
    expect(extractRequests).toHaveLength(1);
    expect(extractRequests[0]!.temperature).toBe(0);
    const system = answerRequests[0]!.messages.find((message) => message.role === "system");
    const systemText = typeof system?.content === "string" ? system.content : JSON.stringify(system?.content);
    expect(systemText).toContain("Resolved facts (same-key sequential updates resolved newest-first");
    expect(systemText).toContain(`Station Alder | location — current: New Harbor 1 (newest; [mem:${newer.get("Alder")!.id}]`);
  });

  it("guard: with every C+ option absent, budgeted packs render the pre-change bytes", async () => {
    const { memory } = await seedStations();
    const packs = [];
    for (const options of [undefined, { tokenBudget: 1400 }, { tokenBudget: 600 }, { tokenBudget: 1400, maxEntries: 3 }] as const) {
      for (const memoryPolicy of [{}, { topK: 4 }, { retrieval: { mode: "hybrid", answerFromRecalledEvidence: true } }]) {
        const pack = await assemble(memory, STATION_QUESTION, options, memoryPolicy);
        expect("resolvedFacts" in pack || "resolvedFactsOmitted" in pack || "resolvedFactsSkipped" in pack || "resolvedFactsTrimmed" in pack).toBe(false);
        packs.push({ pack, rendered: renderContextPack(pack) });
      }
    }
    expect(packs.some(({ pack }) => pack.entries.length > 0)).toBe(true);
    pin("optionsAbsent", packs);
  });

  it("guard: with factResolve on and a budget large enough for everything, the pack is the pre-change pack", async () => {
    const { memory } = await seedStations();
    const packs = [];
    for (const memoryPolicy of [{}, { topK: 6 }, { retrieval: { mode: "hybrid", answerFromRecalledEvidence: true } }]) {
      for (const input of [STATION_QUESTION, "Where was Station Birch located originally?"]) {
        const extractor = stationExtractor();
        const pack = await assemble(memory, input, { factResolve: true, factResolveExtractor: extractor, tokenBudget: 1_000_000 }, memoryPolicy);
        expect(extractor).toHaveBeenCalledTimes(1);
        expect(pack.resolvedFacts).toBeDefined();
        expect(trimmedOf(pack)).toBeUndefined();
        expect(renderContextPack(pack)).toContain(NEWEST_WINS);
        packs.push({ pack, rendered: renderContextPack(pack), seen: extractor.mock.calls[0]![0].records.map(({ id }) => id) });
      }
    }
    pin("largeBudgetOptionsOn", packs);
  });
});
