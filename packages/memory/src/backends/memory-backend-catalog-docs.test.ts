import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance } from "../memory-store-conformance.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";

/**
 * The backend catalog in `docs/memory/16-backends.md` says, for each of the 30 stores, what its
 * conformance kit has run against. A label there is a claim about evidence, so these checks tie
 * each label to the test files that can produce it, and keep every page from claiming more:
 *
 * - CI runs the kit only where a store's own `*.test.ts` calls it: SQLite + vector, and the
 *   in-process fakes of the ten hosted stores. A server-backed store's `*.docker.test.ts` and a
 *   native-package store's `*.optdep.test.ts` skip in CI (no server, no package) and run by hand.
 * - A hosted store's credential-gated live smoke is not a pass: nine of them have never run.
 *   Pinecone's ran against its hosted service on 2026-10-13 (a round trip and a verified erasure,
 *   not the kit), and the pages that say whether it ran must say so.
 * - §16.6 describes the kit: it must name every arm the kit reports and sample its real entry point, and
 *   its sample must equal the lines of the file its include marker names.
 *
 * The pages once said "All 30 backends pass the same conformance suite" and labelled every hosted
 * store "KIT-PASS(FAKE) + LIVE"; the phrase list below keeps those sentences from coming back. It is a
 * phrase list: a reworded overclaim gets past it.
 */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const CATALOG = "docs/memory/16-backends.md";
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** A page's text with every run of whitespace made one space, so a phrase wrapped across lines still matches. */
const flat = (text: string): string => text.replace(/\s+/g, " ");

interface CatalogRow {
  readonly number: number;
  readonly name: string;
  readonly evidence: string;
  readonly provenAgainst: string;
  readonly module: string;
  readonly selection: string;
}

/** The quick-reference table: the rows after the `| # | Backend |` header, up to the first non-row. */
function catalogRows(page: string): CatalogRow[] {
  const lines = page.split("\n");
  const header = lines.findIndex((line) => line.startsWith("| # | Backend |"));
  if (header === -1) throw new Error(`${CATALOG}: no "| # | Backend |" table`);
  const rows: CatalogRow[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.slice(1, -1).split(" | ").map((cell) => cell.trim());
    if (cells.length !== 8) throw new Error(`${CATALOG}: a catalog row needs 8 cells, got ${cells.length}: ${line}`);
    const module = /`([^`]+\.ts)`/.exec(cells[6] ?? "")?.[1];
    if (module === undefined) throw new Error(`${CATALOG}: no module path in: ${line}`);
    rows.push({
      number: Number(cells[0]),
      name: (cells[1] ?? "").replace(/\*/g, ""),
      evidence: cells[4] ?? "",
      provenAgainst: cells[5] ?? "",
      module,
      selection: cells[7] ?? ""
    });
  }
  return rows;
}

/** `packages/memory/src/backends/memory-qdrant.ts` + `.docker.test.ts` -> the sibling file, or undefined. */
function sibling(module: string, suffix: string): string | undefined {
  const path = module.replace(/\.ts$/, suffix);
  return existsSync(join(ROOT, path)) ? path : undefined;
}

const callsKit = (path: string | undefined): boolean =>
  path !== undefined && read(path).includes("runMemoryStoreConformance(");
const assertsPass = (path: string | undefined): boolean =>
  path !== undefined && /verdict\)?\.toBe\("PASS"\)/.test(read(path));

/** Each label, and what the repository must hold for a row to carry it. */
const LABELS: Record<string, (row: CatalogRow) => string[]> = {
  "DAEMON-PROVEN": (row) => {
    const suite = sibling(row.module, ".docker.test.ts");
    return callsKit(suite) && assertsPass(suite) ? [] : [`no *.docker.test.ts that runs the kit and asserts PASS`];
  },
  "KIT-PASS(OPTDEP)": (row) => {
    const suite = sibling(row.module, ".optdep.test.ts");
    return callsKit(suite) && assertsPass(suite) ? [] : [`no *.optdep.test.ts that runs the kit and asserts PASS`];
  },
  "KIT-PASS(CI)": (row) => (callsKit(sibling(row.module, ".test.ts")) ? [] : [`its *.test.ts does not run the kit`]),
  "KIT-PASS(FAKE)": (row) => [
    ...(sibling(row.module, "-fake.ts") ? [] : [`no *-fake.ts transport`]),
    ...(callsKit(sibling(row.module, ".test.ts")) ? [] : [`its *.test.ts does not run the kit against the fake`])
  ],
  "KIT-PASS(EMULATOR)": (row) => {
    const suite = sibling(row.module, ".docker.test.ts");
    return callsKit(suite) && assertsPass(suite) ? [] : [`no *.docker.test.ts that runs the kit against the emulator`];
  }
};

/** A row's labels: its evidence cell, split on " + ". */
const labelsOf = (row: CatalogRow): string[] => row.evidence.split(" + ").map((label) => label.trim());

/** Every markdown page and text reference under `dir`, repository-relative. */
function pagesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (absolute: string): void => {
    for (const name of readdirSync(absolute)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const child = join(absolute, name);
      if (statSync(child).isDirectory()) walk(child);
      else if (name.endsWith(".md") || name.endsWith(".txt")) out.push(relative(ROOT, child));
    }
  };
  walk(join(ROOT, dir));
  return out;
}

/** Sentences that claimed evidence nobody bought. Each was on a page; none may come back. */
const RETIRED_CLAIMS = [
  "All 30 backends pass",
  "across all 30 backends",
  "KIT-PASS(FAKE) + LIVE",
  "KIT-PASS + LIVE",
  "Every store, live or not, also runs its conformance kit in CI",
  "Each runs one conformance kit in CI",
  "exact mode every store returns the same results",
  "Every store returns the same results in the default exact mode",
  "every store gives the same answer, and a conformance kit proves it",
  "a search returns the same records whichever of the",
  "backends behind one interface, the same results on each",
  "results are byte-identical across backends",
  "Results are byte-identical across backends",
  "15 daemon-proven",
  "15 (Omega) vs 0 (Mem0)",
  "15 backends are daemon-proven",
  "returns results identical to the in-memory store in its default exact mode",
  "switching backends does not change answers",
  "guaranteed to produce identical ranking results"
];

/**
 * Pinecone's hosted service passed its live test on 2026-10-13 (the catalog's Pinecone row). These sentences
 * said no such run existed. The nine other hosted stores' pages say it of themselves, rightly, so each
 * phrase is checked only on the page it was on.
 */
const PINECONE_RUN_DENIED: ReadonlyArray<readonly [page: string, phrase: string]> = [
  ["docs/public-docs/integrations/memory/index.md", "no hosted store's live smoke has run"],
  ["docs/public-docs/integrations/memory/index.md", "none has a recorded run"],
  ["docs/public-docs/integrations/memory/pinecone.md", "No run against a real Pinecone index is recorded yet"],
  ["docs/public-docs/integrations/memory/pinecone.md", "no run against the real service is recorded yet"]
];

describe("docs/memory/16-backends.md states each store's evidence exactly", () => {
  const page = read(CATALOG);
  const rows = catalogRows(page);

  it("lists the 30 stores once each, each with a module that exists", () => {
    expect(rows.map((row) => row.number)).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
    expect(new Set(rows.map((row) => row.module)).size).toBe(30);
    expect(rows.filter((row) => !existsSync(join(ROOT, row.module))).map((row) => row.module)).toEqual([]);
  });

  it("claims answer-time selection only for a store whose module declares it (or inherits it)", () => {
    const inherits = ["memory-opensearch.ts", "memory-supabase-pgvector.ts"];
    expect(rows.filter((row) => !row.selection.startsWith("Yes")).map((row) => row.name)).toEqual([]);
    const undeclared = rows.filter((row) => !read(row.module).includes("perSearchSelector = true as const")).map((row) => row.module.split("/").pop());
    expect(undeclared.sort()).toEqual(inherits);
  });

  it("labels every row only with classes the legend defines and the store's own test files back", () => {
    const legend = new Set([...page.matchAll(/^\| \*\*([A-Z][A-Z()-]+)\*\* \|/gm)].map((match) => match[1]));
    expect([...legend].sort()).toEqual(Object.keys(LABELS).sort());
    const problems = rows.flatMap((row) =>
      labelsOf(row).flatMap((label) => {
        const check = LABELS[label];
        if (check === undefined) return [`#${row.number} ${row.name}: "${label}" is not an evidence class`];
        return check(row).map((problem) => `#${row.number} ${row.name} (${label}): ${problem}`);
      })
    );
    expect(problems).toEqual([]);
  });

  it("claims a kit run in CI for exactly the stores whose own *.test.ts runs the kit", () => {
    const claimed = rows
      .filter((row) => labelsOf(row).some((label) => label === "KIT-PASS(CI)" || label === "KIT-PASS(FAKE)"))
      .map((row) => row.name);
    const inCi = rows.filter((row) => callsKit(sibling(row.module, ".test.ts"))).map((row) => row.name);
    expect(claimed).toEqual(inCi);
    expect(inCi).toHaveLength(11);
  });

  it("names, for every store run by hand, the record of that run (a link, or the date of a record the page names), and any linked record exists", () => {
    const byHand = rows.filter((row) =>
      labelsOf(row).some((label) => label === "DAEMON-PROVEN" || label === "KIT-PASS(OPTDEP)" || label === "KIT-PASS(EMULATOR)")
    );
    expect(byHand).toHaveLength(20);
    const recordDates = new Set([...page.matchAll(/\bBACKENDS-(\d{4}-\d{2}-\d{2})\.md\b/g)].map((match) => match[1]));
    const unrecorded = byHand
      .filter((row) => !/\]\([^)#]+\.md(?:#[^)]*)?\)/.test(row.provenAgainst) &&
        ![...row.provenAgainst.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].some(([date]) => recordDates.has(date)))
      .map((row) => row.name);
    expect(unrecorded).toEqual([]);
    const missing = byHand.flatMap((row) =>
      [...row.provenAgainst.matchAll(/\]\(([^)#]+\.md)(?:#[^)]*)?\)/g)]
        .map((match) => join(dirname(CATALOG), match[1] ?? ""))
        .filter((path) => !existsSync(join(ROOT, path)))
    );
    expect(missing).toEqual([]);
  });

  it("names, in §16.6, every arm and tenancy world the kit reports, and samples the kit's real entry point", async () => {
    // The in-memory store held to the kit: the reference compared with itself, so it must PASS, and
    // its report lists every arm the kit runs.
    const report = await runMemoryStoreConformance(
      {
        name: "in-memory",
        legs: "options",
        create: async (legs, bundle) => {
          const store = new InMemoryMemoryStore(legs);
          await store.restoreSnapshot(bundle);
          return store;
        }
      },
      { embedder: createForgeEmbedder(32), graph: true, lexical: true }
    );
    expect(report.verdict).toBe("PASS");
    const start = page.indexOf("## 16.6 ");
    const end = page.indexOf("## 16.7 ");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = page.slice(start, end);
    // `F-stored-perturb` runs only for a subject that can corrupt a stored vector (`perturbStoredVector`);
    // the in-memory store keeps none, so that arm is named here. 18 = ten arms, F-stored-perturb, the four
    // identity arms of the list/delete tenant gate and the three tenancy worlds.
    const names = [...report.arms.map((arm) => arm.arm), "F-stored-perturb", ...report.worlds.map((world) => world.world)];
    expect(names).toHaveLength(18);
    expect(names.filter((name) => !section.includes(`\`${name}\``))).toEqual([]);
    expect(section).toContain("perturbStoredVector");
    expect(section).toMatch(/import \{[^}]*\brunMemoryStoreConformance\b[^}]*\} from "@omega\/memory"/);
    // The sample is a CI-run file's lines under an include marker. The docs gate that compares an include
    // with its file does not read docs/memory in CI, so the copy is held to the file here.
    const include = /<!-- include: (\S+)#L(\d+)-L(\d+) -->\n```ts\n([\s\S]*?)\n```/.exec(section);
    expect(include).not.toBeNull();
    const [, file = "", from = "0", to = "0", body = ""] = include ?? [];
    expect(read(file).split("\n").slice(Number(from) - 1, Number(to)).join("\n")).toBe(body);
  });
});

describe("no page claims more backend evidence than the catalog", () => {
  const pages = [...pagesUnder("docs/memory"), ...pagesUnder("docs/public-docs"), "README.md"];

  it("reads the memory pages, the public pages and the README", () => {
    expect(pages).toContain(CATALOG);
    expect(pages).toContain("docs/public-docs/integrations/memory/index.md");
    expect(pages.length).toBeGreaterThan(100);
  });

  it("retires every sentence that claimed all 30 pass, a live run that never ran, or a kit run in CI for every store", () => {
    const found = pages.flatMap((path) => {
      const text = flat(read(path));
      return RETIRED_CLAIMS.filter((claim) => text.includes(claim)).map((claim) => `${path}: "${claim}"`);
    });
    expect(found).toEqual([]);
  });

  it("says, wherever a page says whether Pinecone's hosted live test ran, that it ran, as the catalog does", () => {
    const pinecone = catalogRows(read(CATALOG)).find((row) => row.name === "Pinecone");
    expect(pinecone?.provenAgainst).toContain("The hosted service passed a live round trip and a verified erasure on a throw-away index, 2026-10-13; the kit has not run against it");
    const silent = [...new Set(PINECONE_RUN_DENIED.map(([page]) => page))].filter((page) => !flat(read(page)).includes("a round trip and a verified erasure, not the kit"));
    expect(silent).toEqual([]);
    const found = PINECONE_RUN_DENIED.filter(([page, phrase]) => flat(read(page)).includes(phrase)).map(
      ([page, phrase]) => `${page}: "${phrase}"`
    );
    expect(found).toEqual([]);
  });
});
