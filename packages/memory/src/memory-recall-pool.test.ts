import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { planMemoryRetrieval } from "./strategy/plan.js";
import { planMemoryQueryVariants } from "./strategy/query-variants.js";
import type { MemoryQuery, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

/**
 *. Four opt-in recall options, each off by default:
 *  1. retrieval.variantPoolFollowsLimit: the bounded variant pool takes max(its own size, the query limit), capped at 200.
 *  3. retrieval.temporalCoverage: a temporal question gets the coverage rerank aggregate and relational questions get.
 *  4. store option lexicalWhenNoEmbedder: a store with no embedder runs the BM25 leg as if `lexical: true` were set.
 * (Option 2, the assembly-side wideAnswerBudget, is covered in packages/core.)
 * Every record below is synthetic.
 */

const COUNT_QUESTION = "How many museums did Ada visit?";

async function museumStore(
  count: number,
  options: ConstructorParameters<typeof InMemoryMemoryStore>[0] = {},
): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore(options);
  for (let index = 0; index < count; index += 1) {
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: `Ada visited museum number ${index} in the old town`,
      tags: [],
      importance: 0.5,
    });
  }
  return store;
}

function query(text: string, limit: number, retrieval?: MemoryRetrievalPolicy): MemoryQuery {
  return {
    text,
    scopes: ["workspace"],
    workspaceId: "w",
    limit,
    ...(retrieval === undefined ? {} : { retrieval }),
  };
}

const contents = (rows: readonly MemorySearchResult[]): string[] =>
  rows.map((row) => row.record.content);

describe("retrieval.variantPoolFollowsLimit", () => {
  it("RED: a fast variant pool follows a limit of 100 past the set 50", async () => {
    const store = await museumStore(90);
    const rows = await store.search(
      query(COUNT_QUESTION, 100, { boundedQueryVariants: "fast", variantPoolFollowsLimit: true }),
    );
    expect(rows.length).toBe(90);
  });

  it("RED: the followed pool is capped at 200 for a larger limit", async () => {
    const store = await museumStore(230);
    const rows = await store.search(
      query(COUNT_QUESTION, 300, { boundedQueryVariants: "fast", variantPoolFollowsLimit: true }),
    );
    expect(rows.length).toBe(200);
  });

  it("guard: fast requests without the option keep 50, quality keeps 100", async () => {
    const store = await museumStore(150);
    expect(
      (await store.search(query(COUNT_QUESTION, 120, { boundedQueryVariants: "fast" }))).length,
    ).toBe(50);
    expect(
      (await store.search(query(COUNT_QUESTION, 140, { boundedQueryVariants: "quality" }))).length,
    ).toBe(100);
    expect(
      planMemoryQueryVariants(COUNT_QUESTION, { boundedQueryVariants: "fast" })?.poolSize,
    ).toBe(50);
  });

  it("guard: a limit below the set pool returns the same rows with and without the option", async () => {
    const store = await museumStore(90);
    const off = await store.search(query(COUNT_QUESTION, 10, { boundedQueryVariants: "fast" }));
    const on = await store.search(
      query(COUNT_QUESTION, 10, { boundedQueryVariants: "fast", variantPoolFollowsLimit: true }),
    );
    expect(contents(on)).toEqual(contents(off));
  });

  it("guard: an explicit selection pool still caps the followed pool", async () => {
    const store = await museumStore(90);
    const rows = await store.search(
      query(COUNT_QUESTION, 100, {
        boundedQueryVariants: "fast",
        variantPoolFollowsLimit: true,
        answerTimeSelection: true,
        selectionPool: 23,
      }),
    );
    expect(rows.length).toBeLessThanOrEqual(23);
  });

  it("guard: only an own data true opts in (an accessor or an inherited true keeps 50)", async () => {
    const store = await museumStore(90);
    const accessor = { boundedQueryVariants: "fast" } as MemoryRetrievalPolicy;
    let reads = 0;
    Object.defineProperty(accessor, "variantPoolFollowsLimit", {
      get: () => {
        reads += 1;
        return true;
      },
      enumerable: false,
    });
    const inherited = Object.assign(
      Object.create({ variantPoolFollowsLimit: true }) as MemoryRetrievalPolicy,
      { boundedQueryVariants: "fast" as const },
    );
    expect((await store.search(query(COUNT_QUESTION, 100, accessor))).length).toBe(50);
    expect((await store.search(query(COUNT_QUESTION, 100, inherited))).length).toBe(50);
    expect(reads).toBe(0);
  });
});

describe("retrieval.temporalCoverage", () => {
  const WHEN = "When did Ada visit the museum?";

  it("RED: a temporal question gets the coverage rerank with the option", () => {
    const plan = planMemoryRetrieval(WHEN, { temporalCoverage: true }, "auto");
    expect(plan.strategy).toBe("temporal");
    expect(plan.coverage).toEqual({ weight: 0.35, poolSize: 200 });
  });

  it("RED: ordering and dated questions the classifier marks temporal get it too, under the law they select", () => {
    for (const text of [
      "Did Ada visit the museum before the concert?",
      "What did Ada do on 2023-10-03?",
    ]) {
      const plan = planMemoryRetrieval(text, { temporalCoverage: true }, "auto");
      expect(plan.classification.matched.some((cue) => cue.startsWith("temporal:"))).toBe(true);
      expect(plan.coverage).toEqual({ weight: 0.35, poolSize: 200 });
      expect(planMemoryRetrieval(text, {}, "auto").coverage).toBeUndefined();
    }
  });

  it("guard: without the option a temporal question carries no coverage; aggregate keeps it either way", () => {
    expect(planMemoryRetrieval(WHEN, {}, "auto").coverage).toBeUndefined();
    expect(planMemoryRetrieval(WHEN, { temporalCoverage: false }, "auto").coverage).toBeUndefined();
    expect(planMemoryRetrieval(COUNT_QUESTION, {}, "auto").coverage).toEqual({
      weight: 0.35,
      poolSize: 200,
    });
    expect(
      planMemoryRetrieval("Where does Ada live?", { temporalCoverage: true }, "auto").coverage,
    ).toBeUndefined();
  });

  it("guard: an accessor temporalCoverage is not invoked and does not opt in", () => {
    const policy = {} as MemoryRetrievalPolicy;
    let reads = 0;
    Object.defineProperty(policy, "temporalCoverage", {
      get: () => {
        reads += 1;
        return true;
      },
      enumerable: false,
    });
    expect(planMemoryRetrieval(WHEN, policy, "auto").coverage).toBeUndefined();
    expect(reads).toBe(0);
  });
});

describe("store option lexicalWhenNoEmbedder", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const bm25 = (rows: readonly MemorySearchResult[]): boolean =>
    rows.some((row) => typeof row.signals?.bm25Score === "number");

  async function seeded<T extends InMemoryMemoryStore | FileMemoryStore>(store: T): Promise<T> {
    // "falcon" is rare and "report" is common, so the BM25 leg can tell the query terms apart and scores the hits.
    for (const content of [
      "the quarterly falcon report is filed",
      "a report on lunch",
      "a report on travel",
      "a note about lunch",
    ]) {
      await store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5 });
    }
    return store;
  }

  it("RED: an in-memory store with no embedder runs the BM25 leg", async () => {
    const store = await seeded(
      new InMemoryMemoryStore({ embedder: null, lexicalWhenNoEmbedder: true }),
    );
    expect(bm25(await store.search(query("falcon report", 5)))).toBe(true);
  });

  it("RED: a file store with no embedder runs the BM25 leg", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ref1347-"));
    dirs.push(dir);
    const store = await seeded(
      new FileMemoryStore(join(dir, "memory.json"), {
        embedder: null,
        lexicalWhenNoEmbedder: true,
      }),
    );
    expect(bm25(await store.search(query("falcon report", 5)))).toBe(true);
  });

  it("guard: the default store, an explicit lexical off and a store with an embedder run no BM25 leg", async () => {
    expect(
      bm25(
        await (await seeded(new InMemoryMemoryStore({ embedder: null }))).search(
          query("falcon report", 5),
        ),
      ),
    ).toBe(false);
    expect(
      bm25(
        await (
          await seeded(
            new InMemoryMemoryStore({
              embedder: null,
              lexical: false,
              lexicalWhenNoEmbedder: true,
            }),
          )
        ).search(query("falcon report", 5)),
      ),
    ).toBe(false);
    const embedder = { embed: (text: string) => [text.length % 7, 1] };
    expect(
      bm25(
        await (
          await seeded(new InMemoryMemoryStore({ embedder, lexicalWhenNoEmbedder: true }))
        ).search(query("falcon report", 5)),
      ),
    ).toBe(false);
  });

  it("guard: an accessor lexicalWhenNoEmbedder is not invoked and does not opt in", async () => {
    const options = { embedder: null };
    let reads = 0;
    Object.defineProperty(options, "lexicalWhenNoEmbedder", {
      get: () => {
        reads += 1;
        return true;
      },
      enumerable: true,
    });
    expect(
      bm25(
        await (await seeded(new InMemoryMemoryStore(options))).search(query("falcon report", 5)),
      ),
    ).toBe(false);
    expect(reads).toBe(0);
  });
});

describe("options off: ranking is byte-identical to BASE", () => {
  // The sha256 of the ranked contents for a synthetic fixture, computed at BASE (7bfb5857) with
  // every new option absent. It changes only if the options-off ranking changes.
  const FIXTURE_DIGEST = "7ae52efef485a440adc0c1e7bf1d757e3e90f09ea1c9e27749f320ee69e1ec01";

  it("guard: the options-off ranking digest matches BASE", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const people = ["Ada", "Bora", "Cyd"],
      places = ["museum", "harbour", "library"];
    for (let index = 0; index < 120; index += 1) {
      await store.put({
        scope: "workspace",
        workspaceId: "w",
        content: `${people[index % 3]} visited the ${places[index % 3]} on day ${index} with note ${index * 7}`,
        tags: [],
        importance: 0.5,
      });
    }
    const cases: Array<[string, number, MemoryRetrievalPolicy | undefined]> = [
      [COUNT_QUESTION, 100, { boundedQueryVariants: "fast" }],
      [COUNT_QUESTION, 100, { boundedQueryVariants: "quality" }],
      ["When did Bora visit the harbour?", 30, { strategy: "auto" }],
      ["When did Bora visit the harbour?", 30, { boundedQueryVariants: "fast", strategy: "auto" }],
      ["Which places did Ada and Cyd visit?", 60, { boundedQueryVariants: "fast" }],
      ["library note", 20, undefined],
    ];
    const ranked: string[][] = [];
    for (const [text, limit, retrieval] of cases)
      ranked.push(contents(await store.search(query(text, limit, retrieval))));
    const digest = createHash("sha256").update(JSON.stringify(ranked)).digest("hex");
    expect(digest).toBe(FIXTURE_DIGEST);
  });
});
