/**
 * F-L03-04 (MA-N6): every price omega chat's turn pricing uses, and every built-in price of a spend budget, is the vendor's
 * list price, with the page and the date it was read, and equals a pinned snapshot of that page's values, each read at its
 * own column (`model-list-prices.fixture.ts`, MA-N6-b LOW-1).
 */
import { describe, expect, it } from "vitest";
import { OPENAI_CALL_RATE_ROWS, OPENROUTER_GEMINI_CACHE_STORAGE, OPENROUTER_LONG_PROMPT_OVERRIDES, VENDOR_PRICE_PAGES, type VendorPriceField, type VendorPricePageSnapshot, type VendorPriceRowSnapshot } from "./model-list-prices.fixture.js";
import { modelCallPrice, modelListPrice, OMEGA_MODEL_CALL_RATES, OMEGA_MODEL_LIST_PRICES, VERTEX_REGION_PLACEHOLDER, type OmegaModelListPrice } from "./model-list-prices.js";
import { knownModelPrice, OMEGA_KNOWN_MODEL_PRICES, type OmegaModelPrice } from "./spend-budget.js";

function snapshotPrice(row: VendorPriceRowSnapshot): OmegaModelPrice {
  return {
    inputPerMillionUsd: row.inputPerMillionUsd,
    outputPerMillionUsd: row.outputPerMillionUsd,
    ...(row.cacheReadPerMillionUsd !== undefined ? { cacheReadPerMillionUsd: row.cacheReadPerMillionUsd } : {}),
    ...(row.cacheWritePerMillionUsd !== undefined ? { cacheWritePerMillionUsd: row.cacheWritePerMillionUsd } : {})
  };
}

/** A table line's cells: split at `|`, one leading and one trailing `|` dropped, each trimmed. */
function tableCells(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  return (inner.endsWith("|") ? inner.slice(0, -1) : inner).split("|").map((cell) => cell.trim());
}

/** The amount a row prints for `field`, read at the page's `priceCells` place for it (its column, or beside its label). */
function printedAtItsPlace(page: VendorPricePageSnapshot, row: VendorPriceRowSnapshot, field: VendorPriceField): number | undefined {
  const at = page.priceCells[field];
  if (at === undefined) return undefined;
  const line = row.quote[at.line];
  if (line === undefined) return undefined;
  let text = line;
  if (at.column !== undefined) {
    const cells = tableCells(line);
    expect(cells, `${row.row}: line ${at.line} has one cell per column`).toHaveLength(page.columns!.length);
    text = cells[page.columns!.indexOf(at.column)]!;
  }
  const match = new RegExp(at.pattern ?? "\\$([0-9]+(?:\\.[0-9]+)?)").exec(text);
  return match === null ? undefined : Number(match[1]);
}

/** The snapshot table (a page, or one table of a page read once) that holds a list entry's row, and the row (see withAnthropicWriteRate). */
function snapshotOf(listed: OmegaModelListPrice): { readonly page: VendorPricePageSnapshot; readonly row: VendorPriceRowSnapshot } | undefined {
  for (const page of VENDOR_PRICE_PAGES.filter((candidate) => candidate.url === listed.source.url)) {
    const row = page.rows.find((candidate) => candidate.row === listed.source.row);
    if (row !== undefined) return { page, row: withGeminiWriteRate(listed, withAnthropicWriteRate(listed, row)) };
  }
  return undefined;
}

describe("vendor list prices match the pinned snapshot of each vendor's price page", () => {
  it.each(OMEGA_MODEL_LIST_PRICES.map((listed) => [listed.ids[0]!, listed] as const))(
    "%s: the price, its ids, the vendor and the access date are the snapshot's",
    (_id, listed) => {
      expect(VENDOR_PRICE_PAGES.some((candidate) => candidate.url === listed.source.url), `no snapshot of ${listed.source.url}`).toBe(true);
      const found = snapshotOf(listed);
      expect(found, `no row "${listed.source.row}" in the snapshot of ${listed.source.url}`).toBeDefined();
      const { page, row } = found!;
      expect(listed.source.vendor).toBe(page.vendor);
      expect(listed.source.accessed).toBe(page.accessedAt.slice(0, 10));
      expect([...listed.ids].sort()).toEqual([...row.ids].sort());
      expect(listed.price).toEqual(snapshotPrice(row));
    }
  );

  it("every value in the snapshot is printed in its row's quoted page text", () => {
    for (const page of VENDOR_PRICE_PAGES) {
      for (const row of page.rows) {
        const printed = [...row.quote.join("\n").matchAll(/\$([0-9]+(?:\.[0-9]+)?)/g)].map((match) => Number(match[1]));
        for (const value of Object.values(snapshotPrice(row))) {
          expect(printed, `${page.vendor}: ${row.row} prints no $${value}`).toContain(value);
        }
        if (row.perToken !== undefined) {
          expect(Number(row.perToken.pricing.prompt) * 1_000_000).toBeCloseTo(row.inputPerMillionUsd, 9);
          expect(Number(row.perToken.pricing.completion) * 1_000_000).toBeCloseTo(row.outputPerMillionUsd, 9);
          expect(Number(row.perToken.pricing.input_cache_read) * 1_000_000).toBeCloseTo(row.cacheReadPerMillionUsd!, 9);
          if (row.cacheWritePerMillionUsd !== undefined) {
            // The page rounds the machine-readable 1/12 of a dollar per million to five places ($0.08333).
            expect(Number(row.perToken.pricing.input_cache_write) * 1_000_000).toBeCloseTo(row.cacheWritePerMillionUsd, 5);
          }
        }
        if (row.idSource !== undefined) {
          for (const id of row.ids) {
            expect(row.idSource.quote, `${row.row}: ${id}`).toContain(`\`${id.slice(id.indexOf(":") + 1)}\``);
          }
        }
      }
    }
  });

  it("every value is printed under its own column (or beside its own label), not only somewhere in its row", () => {
    for (const page of VENDOR_PRICE_PAGES) {
      for (const column of page.columns ?? []) {
        expect(page.header, `${page.vendor}: column "${column}"`).toContain(column);
      }
      for (const [field, at] of Object.entries(page.priceCells)) {
        if (at.column !== undefined) expect(page.columns, `${page.vendor}: ${field}`).toContain(at.column);
      }
      for (const row of page.rows) {
        for (const [field, value] of Object.entries(snapshotPrice(row)) as [VendorPriceField, number][]) {
          expect(printedAtItsPlace(page, row, field), `${page.vendor}: ${row.row}: ${field}`).toBe(value);
        }
      }
    }
    // The 5-minute cache write is the one the list carries (Omega's cache points are `ephemeral`), never the 1-hour one.
    const anthropic = VENDOR_PRICE_PAGES.find((page) => page.vendor === "Anthropic")!;
    expect(anthropic.priceCells.cacheWritePerMillionUsd?.column).toBe("5m cache writes");
  });

  it("every snapshot row is the source of exactly one list price, and nothing else is listed", () => {
    for (const page of VENDOR_PRICE_PAGES) {
      expect(page.url.startsWith("https://"), page.url).toBe(true);
      expect(page.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(Number.isNaN(Date.parse(page.accessedAt))).toBe(false);
      // Two tables of one page are one reading of it: the same time and bytes.
      for (const other of VENDOR_PRICE_PAGES.filter((candidate) => candidate.url === page.url)) {
        expect([other.vendor, other.accessedAt, other.sha256, other.requestedUrl], page.url).toEqual([page.vendor, page.accessedAt, page.sha256, page.requestedUrl]);
      }
      for (const row of page.rows) {
        const users = OMEGA_MODEL_LIST_PRICES.filter((listed) => listed.source.url === page.url && listed.source.row === row.row);
        expect(users, `${page.vendor}: ${row.row}`).toHaveLength(1);
      }
    }
    const rows = VENDOR_PRICE_PAGES.reduce((count, page) => count + page.rows.length, 0);
    expect(OMEGA_MODEL_LIST_PRICES).toHaveLength(rows);
  });

  it("each provider id has one price, and every source date is a real UTC date", () => {
    const ids = OMEGA_MODEL_LIST_PRICES.flatMap((listed) => listed.ids);
    expect(new Set(ids).size).toBe(ids.length);
    for (const listed of OMEGA_MODEL_LIST_PRICES) {
      expect(listed.source.accessed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(new Date(`${listed.source.accessed}T00:00:00Z`).toISOString().slice(0, 10)).toBe(listed.source.accessed);
    }
  });
});

describe("the two readers of the list", () => {
  it("OMEGA_KNOWN_MODEL_PRICES is derived from OMEGA_MODEL_LIST_PRICES, the one price table: every id and every rate agree", () => {
    // Lead ruling 341 (#5): the list is canonical; the spend ledger's built-in table is its builtIn subset, the same
    // price objects (toBe, not only toEqual), so the two cannot drift apart: a copy of a rate would fail here.
    const builtIn = OMEGA_MODEL_LIST_PRICES.filter((listed) => listed.builtIn);
    const fromList = builtIn.flatMap((listed) => listed.ids.filter((id) => !id.endsWith(`@${VERTEX_REGION_PLACEHOLDER}`)).map((id) => [id, listed] as const));
    expect(Object.keys(OMEGA_KNOWN_MODEL_PRICES)).toEqual(fromList.map(([id]) => id));
    for (const [id, listed] of fromList) {
      expect(OMEGA_KNOWN_MODEL_PRICES[id], id).toBe(listed.price);
      for (const field of ["inputPerMillionUsd", "outputPerMillionUsd", "cacheReadPerMillionUsd", "cacheWritePerMillionUsd"] as const) {
        expect(OMEGA_KNOWN_MODEL_PRICES[id]?.[field], `${id} ${field}`).toBe(listed.price[field]);
      }
    }
    for (const [id, price] of Object.entries(OMEGA_KNOWN_MODEL_PRICES)) {
      expect(builtIn.some((listed) => listed.ids.includes(id) && listed.price === price), id).toBe(true);
      expect(knownModelPrice(id), id).toBe(price);
    }
    expect(Object.isFrozen(OMEGA_KNOWN_MODEL_PRICES)).toBe(true);
  });

  it("a spend budget with no priceTable knows all builtIn mainstream models across Vertex, OpenAI, Anthropic, Google, DeepSeek, and OpenRouter", () => {
    const builtIn = OMEGA_MODEL_LIST_PRICES.filter((listed) => listed.builtIn);
    const exactIds = builtIn.flatMap((listed) => listed.ids).filter((id) => !id.endsWith(`@${VERTEX_REGION_PLACEHOLDER}`));
    expect(Object.keys(OMEGA_KNOWN_MODEL_PRICES)).toEqual(exactIds);
    for (const listed of builtIn) {
      for (const id of listed.ids) {
        const probe = id.replace(`@${VERTEX_REGION_PLACEHOLDER}`, "@europe-west4");
        expect(knownModelPrice(probe), probe).toEqual(listed.price);
        expect(modelListPrice(probe), probe).toEqual(listed.price);
      }
    }
    expect(knownModelPrice("vertex:gemini-3.5-flash@GLOBAL")).toEqual(OMEGA_KNOWN_MODEL_PRICES["vertex:gemini-3.5-flash"]);
    expect(OMEGA_KNOWN_MODEL_PRICES["vertex-maas:zai-org/glm-5-maas"]).toEqual({ inputPerMillionUsd: 1, outputPerMillionUsd: 3.2, cacheReadPerMillionUsd: 0.1 });
    expect(knownModelPrice("openai:gpt-4o-mini")).toEqual({ inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cacheReadPerMillionUsd: 0.075 });
    expect(knownModelPrice("openai:gpt-5")).toEqual({ inputPerMillionUsd: 1.25, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.125 });
    expect(knownModelPrice("openai:o3")).toEqual({ inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.5 });
    expect(knownModelPrice("anthropic:claude-sonnet-4-5")?.inputPerMillionUsd).toBe(3);
    expect(knownModelPrice("anthropic:claude-opus-4-6")?.outputPerMillionUsd).toBe(25);
    expect(knownModelPrice("google:gemini-2.5-flash")?.inputPerMillionUsd).toBe(0.3);
    expect(knownModelPrice("google:gemini-3-flash")?.inputPerMillionUsd).toBe(0.5);
    expect(knownModelPrice("google:gemini-3.5-flash-lite")).toEqual({ inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.03 });
    expect(knownModelPrice("anthropic:claude-opus-5-5")).toEqual({ inputPerMillionUsd: 4, outputPerMillionUsd: 20, cacheWritePerMillionUsd: 5, cacheReadPerMillionUsd: 0.2 });
    expect(knownModelPrice("anthropic:claude-sonnet-5-5")).toEqual({ inputPerMillionUsd: 2, outputPerMillionUsd: 10, cacheWritePerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.1 });
    expect(knownModelPrice("openai:gpt-6.2-astra")).toEqual({ inputPerMillionUsd: 8, outputPerMillionUsd: 40, cacheReadPerMillionUsd: 0.4, cacheWritePerMillionUsd: 10 });
    expect(knownModelPrice("google:gemini-4")).toEqual({ inputPerMillionUsd: 2, outputPerMillionUsd: 12, cacheReadPerMillionUsd: 0.2 });
    expect(knownModelPrice("vertex:gemini-4@us-central1")).toEqual({ inputPerMillionUsd: 2.2, outputPerMillionUsd: 13.2, cacheReadPerMillionUsd: 0.22 });
    expect(knownModelPrice("openrouter:anthropic/claude-opus-5-5")?.inputPerMillionUsd).toBe(4);
    for (const id of ["openai:gpt-6.2", "openrouter:openai/gpt-6.2", "openrouter:openai/gpt-6.2-astra"]) expect(knownModelPrice(id)?.inputPerMillionUsd, id).toBe(8); // 1.9.0 priced the short name too
    expect(knownModelPrice("openrouter:google/gemini-4")?.inputPerMillionUsd).toBe(2);
    expect(knownModelPrice("deepseek:deepseek-chat")?.inputPerMillionUsd).toBe(0.28);
    expect(knownModelPrice("openrouter:openai/gpt-4o-mini")).toEqual({ inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cacheReadPerMillionUsd: 0.075 });
    expect(knownModelPrice("openrouter:anthropic/claude-sonnet-4.5")?.inputPerMillionUsd).toBe(3);
    // No regional GLM-5 rate is published, so a region-qualified vertex-maas: id stays unpriced, in any case.
    for (const unpriced of ["vertex-maas:zai-org/glm-5-maas@us-central1", "vertex-maas:zai-org/glm-5-maas@GLOBAL", "vertex-maas:zai-org/glm-4.7-maas", "toString"]) {
      expect(knownModelPrice(unpriced), unpriced).toBeUndefined();
    }
    for (const listed of OMEGA_MODEL_LIST_PRICES.filter((candidate) => !candidate.builtIn)) {
      for (const id of listed.ids) expect(knownModelPrice(id), id).toBeUndefined();
    }
  });

  it("modelListPrice reads every entry, and prices nothing the list does not name", () => {
    expect(modelListPrice("openrouter:google/gemini-3.5-flash")).toEqual({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15, cacheWritePerMillionUsd: 1.58333 });
    expect(modelListPrice("claude:claude-sonnet-4-6")).toEqual(modelListPrice("anthropic:claude-sonnet-4-6"));
    expect(modelListPrice("vertex:gemini-3.5-flash@us-central1")?.inputPerMillionUsd).toBe(1.65);
    expect(modelListPrice("vertex:gemini-3.5-flash@<region>")).toBeUndefined();
    for (const unlisted of ["google:gemini-3.5-flash", "vertex:gemini-3.5-pro", "openai:gpt-5.5", "openai:gpt-4o-2024-05-13", "anthropic:claude-haiku-5-5", "gemini-3.5-flash", "toString"]) {
      expect(modelListPrice(unlisted), unlisted).toBeUndefined();
    }
  });
});

// Declared last so the lines above keep their numbers (docs cite them).
/** The Anthropic page's snapshot row for the model an `openrouter:anthropic/*` entry names, or undefined. */
function anthropicRowFor(listed: OmegaModelListPrice): VendorPriceRowSnapshot | undefined {
  const anthropic = VENDOR_PRICE_PAGES.find((page) => page.vendor === "Anthropic")!;
  const names = listed.ids.map((id) => id.slice("openrouter:anthropic/".length).replaceAll(".", "-"));
  return anthropic.rows.find((row) => names.some((name) => row.ids.includes(`anthropic:${name}`) || row.ids.includes(`anthropic:${name}-0`)));
}

/**
 * OpenRouter's catalog prints no cache-write rate, so an `openrouter:anthropic/*` entry carries Anthropic's 5-minute write
 * rate for the same model (`openRouterAnthropicCacheWrite` in model-list-prices.ts). Its snapshot row is read with the
 * write rate of the Anthropic page's own row for that model, when that row prints the same input rate; every other row
 * is returned as it is.
 */
function withAnthropicWriteRate(listed: OmegaModelListPrice, row: VendorPriceRowSnapshot): VendorPriceRowSnapshot {
  if (!listed.ids.every((id) => id.startsWith("openrouter:anthropic/")) || row.cacheWritePerMillionUsd !== undefined) return row;
  const anthropic = anthropicRowFor(listed);
  if (anthropic?.cacheWritePerMillionUsd === undefined || anthropic.inputPerMillionUsd !== row.inputPerMillionUsd) return row;
  return { ...row, cacheWritePerMillionUsd: anthropic.cacheWritePerMillionUsd };
}

describe("OpenRouter Anthropic cache writes", () => {
  it("every openrouter:anthropic/* entry carries the 5-minute write rate Anthropic's page prints for the same model", () => {
    const anthropicPage = VENDOR_PRICE_PAGES.find((page) => page.vendor === "Anthropic")!;
    const entries = OMEGA_MODEL_LIST_PRICES.filter((listed) => listed.ids.every((id) => id.startsWith("openrouter:anthropic/")));
    expect(entries).toHaveLength(8);
    for (const listed of entries) {
      const anthropic = anthropicRowFor(listed);
      expect(anthropic, listed.ids[0]).toBeDefined();
      expect(listed.price.inputPerMillionUsd, listed.ids[0]).toBe(anthropic!.inputPerMillionUsd);
      expect(listed.price.cacheWritePerMillionUsd, listed.ids[0]).toBe(printedAtItsPlace(anthropicPage, anthropic!, "cacheWritePerMillionUsd"));
      expect(listed.price.cacheWritePerMillionUsd, listed.ids[0]).toBe(listed.price.inputPerMillionUsd * 1.25);
    }
    expect(knownModelPrice("openrouter:anthropic/claude-sonnet-4.5")).toEqual({ inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3, cacheWritePerMillionUsd: 3.75 });
    // Every other OpenRouter entry keeps the catalog's three rates.
    expect(modelListPrice("openrouter:openai/gpt-4o")?.cacheWritePerMillionUsd).toBeUndefined();
    expect(modelListPrice("openrouter:deepseek/deepseek-chat")?.cacheWritePerMillionUsd).toBeUndefined();
  });
});

/**
 * The whole cache-write rate of an `openrouter:google/gemini*` entry by OpenRouter's formula: its input rate plus the
 * storage price the model list prints for it, or, for a model listed as `notPublished`, the highest one printed for its kind.
 * Undefined when the snapshot says nothing about the model.
 */
function geminiWriteRate(listed: OmegaModelListPrice): number | undefined {
  const { published, notPublished } = OPENROUTER_GEMINI_CACHE_STORAGE;
  const names = listed.ids.map((id) => id.slice("openrouter:".length));
  const own = names.find((name) => published[name] !== undefined);
  const kind = names.map((name) => notPublished[name]).find((value) => value !== undefined);
  const perToken = own !== undefined
    ? Number(published[own])
    : kind !== undefined
      ? Math.max(...Object.entries(published).filter(([name]) => name.includes(`-${kind}`)).map(([, price]) => Number(price)))
      : undefined;
  return perToken === undefined ? undefined : Number((listed.price.inputPerMillionUsd + perToken * 1_000_000).toFixed(5));
}

function isOpenRouterGemini(listed: OmegaModelListPrice): boolean {
  return listed.ids.some((id) => id.startsWith("openrouter:google/gemini"));
}

/** An OpenRouter Gemini row read with its whole write rate: the pages print none, or only the storage part. */
function withGeminiWriteRate(listed: OmegaModelListPrice, row: VendorPriceRowSnapshot): VendorPriceRowSnapshot {
  const rate = isOpenRouterGemini(listed) ? geminiWriteRate(listed) : undefined;
  return rate === undefined ? row : { ...row, cacheWritePerMillionUsd: rate };
}

describe("OpenRouter Gemini cache writes", () => {
  it("every openrouter:google/gemini* entry charges a write at input plus storage, by OpenRouter's formula", () => {
    const entries = OMEGA_MODEL_LIST_PRICES.filter(isOpenRouterGemini);
    expect(entries.length).toBeGreaterThan(0);
    for (const listed of entries) {
      const rate = geminiWriteRate(listed);
      expect(rate, `${listed.ids[0]}: add its storage price to OPENROUTER_GEMINI_CACHE_STORAGE (published, or notPublished with its kind)`).toBeDefined();
      expect(listed.price.cacheWritePerMillionUsd, listed.ids[0]).toBe(rate);
      expect(listed.price.cacheWritePerMillionUsd!, listed.ids[0]).toBeGreaterThan(listed.price.inputPerMillionUsd);
    }
  });

  it("calls a storage price unpublished only for a model the list prints none for", () => {
    const { published, notPublished } = OPENROUTER_GEMINI_CACHE_STORAGE;
    for (const name of Object.keys(notPublished)) expect(published[name], name).toBeUndefined();
  });
});

describe("the price of one call", () => {
  /** The rates a table row prints from `first` on: input, output, cached input and, in a wide row, the 30-minute cache write. */
  const printed = (row: string, first: number): OmegaModelPrice | undefined => {
    const cells = tableCells(row);
    const at = (index: number): number | undefined => (cells[index]?.startsWith("$") ? Number(cells[index]!.slice(1)) : undefined);
    if (at(first) === undefined) return undefined;
    const [cacheRead, cacheWrite] = [at(first + 2), at(first + 3)];
    return {
      inputPerMillionUsd: at(first)!, outputPerMillionUsd: at(first + 1)!,
      ...(cacheRead !== undefined ? { cacheReadPerMillionUsd: cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWritePerMillionUsd: cacheWrite } : {})
    };
  };
  const rowOf = (rows: readonly string[], id: string): string | undefined =>
    rows.find((row) => tableCells(row)[0]!.split(" ")[0] === id.slice("openai:".length));

  it("carries every long-prompt and Fast rate the pages print for a listed model, and no other", () => {
    const expected: Record<string, unknown> = {};
    for (const id of OMEGA_MODEL_LIST_PRICES.map((listed) => listed.ids[0]!).filter((id) => id.startsWith("openai:"))) {
      const [standard, fast] = [rowOf(OPENAI_CALL_RATE_ROWS.long, id), rowOf(OPENAI_CALL_RATE_ROWS.fast, id)];
      const rates = {
        long: standard === undefined ? undefined : printed(standard, 6),
        fast: fast === undefined ? undefined : printed(fast, 1),
        fastLong: fast === undefined ? undefined : printed(fast, 6)
      };
      if (standard !== undefined) expect(printed(standard, 1), `${id}: the short-prompt rate is the list price`).toEqual(modelListPrice(id));
      if (Object.values(rates).some((rate) => rate !== undefined)) expected[id] = rates;
    }
    for (const { model, overrides } of OPENROUTER_LONG_PROMPT_OVERRIDES) {
      const [row, ...others] = JSON.parse(overrides) as { min_prompt_tokens: number; prompt: string; completion: string; input_cache_read: string; input_cache_write?: string }[];
      expect([row!.min_prompt_tokens, others.length], model).toEqual([272_000, 0]);
      const million = (perToken: string): number => Number((Number(perToken) * 1_000_000).toFixed(9));
      expected[`openrouter:${model}`] = { long: {
        inputPerMillionUsd: million(row!.prompt), outputPerMillionUsd: million(row!.completion), cacheReadPerMillionUsd: million(row!.input_cache_read),
        ...(row!.input_cache_write !== undefined ? { cacheWritePerMillionUsd: million(row!.input_cache_write) } : {})
      } };
    }
    expect(OMEGA_MODEL_CALL_RATES).toEqual(expected);
  });

  const rate = (id: string, call: { readonly serviceTier?: string; readonly inputTokens?: number }): number[] => {
    const price = modelCallPrice(modelListPrice(id)!, call);
    return [price.inputPerMillionUsd, price.outputPerMillionUsd];
  };

  it.each([
    ["no tier named", {}, [8, 40]],
    ["served at the standard tier", { serviceTier: "default" }, [8, 40]],
    ["a server that names no real tier", { serviceTier: "auto" }, [8, 40]],
    ["served at the priority tier", { serviceTier: "priority" }, [16, 80]],
    ["the same tier under its newer name", { serviceTier: "fast" }, [16, 80]],
    ["a tier with an unknown name counts as the dearer one", { serviceTier: "warp" }, [16, 80]],
    ["272,000 input tokens is still a short prompt", { serviceTier: "default", inputTokens: 272_000 }, [8, 40]],
    ["a long prompt", { serviceTier: "default", inputTokens: 272_001 }, [16, 60]],
    ["a long prompt at the priority tier", { serviceTier: "priority", inputTokens: 300_000 }, [32, 120]]
  ])("gpt-6.3-astra: %s", (_name, call, expected) => {
    expect(rate("openai:gpt-6.3-astra", call)).toEqual(expected);
  });

  it("takes the dearer guess where OpenAI prints no rate, and leaves every other vendor's price alone", () => {
    // No Fast row: twice the standard price. No long-prompt Fast rate: twice the long-prompt price.
    expect(modelCallPrice(modelListPrice("openai:gpt-5.4-nano")!, { serviceTier: "priority" })).toEqual({ inputPerMillionUsd: 0.4, outputPerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.04 });
    expect(modelCallPrice(modelListPrice("openai:gpt-5.4")!, { serviceTier: "priority", inputTokens: 300_000 })).toEqual({ inputPerMillionUsd: 10, outputPerMillionUsd: 45, cacheReadPerMillionUsd: 1 });
    expect(rate("openai:gpt-6.2", { serviceTier: "priority" })).toEqual([16, 80]);
    expect(rate("openrouter:openai/gpt-5.4", { serviceTier: "priority" })).toEqual([2.5, 15]);
    expect(rate("openrouter:openai/gpt-5.4", { inputTokens: 300_000 })).toEqual([5, 22.5]);
    expect(rate("openrouter:openai/gpt-5.4", { serviceTier: "priority", inputTokens: 300_000 })).toEqual([5, 22.5]);
    expect(rate("openai:gpt-4o", { serviceTier: "priority", inputTokens: 300_000 })).toEqual([4.25, 17]);
    for (const listed of OMEGA_MODEL_LIST_PRICES.filter((candidate) => !/openai/.test(candidate.ids[0]!))) {
      expect(modelCallPrice(listed.price, { serviceTier: "priority", inputTokens: 900_000 }), listed.ids[0]).toBe(listed.price);
    }
    const own: OmegaModelPrice = { inputPerMillionUsd: 1, outputPerMillionUsd: 2 };
    expect(modelCallPrice(own, { serviceTier: "priority", inputTokens: 300_000 })).toBe(own);
  });

  it("never costs less than the list price", () => {
    for (const listed of OMEGA_MODEL_LIST_PRICES) {
      for (const call of [{ serviceTier: "priority" }, { inputTokens: 300_000 }, { serviceTier: "priority", inputTokens: 300_000 }]) {
        const price = modelCallPrice(listed.price, call);
        for (const field of Object.keys(listed.price) as (keyof OmegaModelPrice)[]) expect(price[field], `${listed.ids[0]} ${field}`).toBeGreaterThanOrEqual(listed.price[field]!);
      }
    }
  });
});
