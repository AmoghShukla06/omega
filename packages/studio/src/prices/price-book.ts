// The price table: one concern, storage. Studio's built-in prices are core's (OMEGA_KNOWN_MODEL_PRICES, with the day
// and page each was read from, below), and the prices you set live in `prices.json` beside the dev store
// (`.omega/studio/prices.json`), written atomically. A row you set wins over a built-in one for the same model. The
// file is read again whenever it changed on disk, so a hand edit applies to the next call recorded. A file that is not
// valid JSON is never overwritten: the table says why, uses the built-in rows only, and a write is refused until the
// file is fixed or removed. A dev store in memory keeps your rows in memory.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { knownModelPrice, OMEGA_KNOWN_MODEL_PRICES, OMEGA_MODEL_LIST_PRICES, withFileLock } from "@omega/core";
import {
  parseStudioPriceModel, parseStudioPriceRates, StudioProtocolError, type StudioModelPrice, type StudioPriceRates, type StudioPriceTable
} from "@omega/studio-protocol";

const HISTORICAL_AS_OF_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  "vertex-maas:zai-org/glm-5-maas": "2026-10-19",
  "vertex-maas:zai-org/glm-5-maas@global": "2026-10-19"
});

/** Where each built-in price was read. Derived from core's one list price table so every model core prices is covered. */
export const BUILT_IN_PRICE_SOURCES: Readonly<Record<string, { readonly asOf: string; readonly url: string }>> = Object.freeze(
  Object.fromEntries(
    OMEGA_MODEL_LIST_PRICES
      .filter((entry) => entry.builtIn)
      .flatMap((entry) =>
        entry.ids
          .filter((id) => Object.hasOwn(OMEGA_KNOWN_MODEL_PRICES, id))
          .map((id) => [
            id,
            Object.freeze({
              asOf: Object.hasOwn(HISTORICAL_AS_OF_OVERRIDES, id) ? HISTORICAL_AS_OF_OVERRIDES[id]! : entry.source.accessed,
              url: entry.source.url
            })
          ] as const)
      )
  )
);

/** What pricing a call needs: the rates for a model id, or undefined when there are none. */
export interface StudioPriceLookup {
  priceOf(model: string): StudioPriceRates | undefined;
}

interface YourRow extends StudioPriceRates { readonly setAt: string }
interface Loaded { readonly rows: ReadonlyMap<string, YourRow>; readonly problem: string | null; readonly stamp: string }

const FILE = "prices.json";

export class StudioPriceBook implements StudioPriceLookup {
  private loaded: Loaded = { rows: new Map(), problem: null, stamp: "" };

  /** `file`: where your rows are kept (undefined: in memory); `root`: the project folder the table names it from. */
  private constructor(readonly file: string | undefined, private readonly root: string | undefined) {}

  /** The price table of the dev store at `location` (`prices.json` beside it, or memory for `:memory:`). */
  static forStore(location: string, root?: string): StudioPriceBook {
    return new StudioPriceBook(location === ":memory:" ? undefined : path.join(path.dirname(path.resolve(location)), FILE), root);
  }

  /** Your row for the model, else the built-in price (regional Vertex ids included), else undefined. */
  priceOf(model: string): StudioPriceRates | undefined {
    const yours = this.rows().rows.get(model);
    if (yours !== undefined) return { inputPerMillionUsd: yours.inputPerMillionUsd, outputPerMillionUsd: yours.outputPerMillionUsd };
    const built = knownModelPrice(model);
    return built === undefined ? undefined : { inputPerMillionUsd: built.inputPerMillionUsd, outputPerMillionUsd: built.outputPerMillionUsd };
  }

  /** Every row, yours first where you set one, then by model id. */
  table(): StudioPriceTable {
    const { rows, problem } = this.rows();
    const prices: StudioModelPrice[] = [];
    for (const [model, row] of [...rows].sort(([a], [b]) => a.localeCompare(b))) {
      prices.push({ model, inputPerMillionUsd: row.inputPerMillionUsd, outputPerMillionUsd: row.outputPerMillionUsd, source: "you", asOf: row.setAt, url: null });
    }
    for (const [model, price] of Object.entries(OMEGA_KNOWN_MODEL_PRICES).sort(([a], [b]) => a.localeCompare(b))) {
      if (rows.has(model)) continue;
      const source = Object.hasOwn(BUILT_IN_PRICE_SOURCES, model) ? BUILT_IN_PRICE_SOURCES[model] : undefined;
      prices.push({
        model, inputPerMillionUsd: price.inputPerMillionUsd, outputPerMillionUsd: price.outputPerMillionUsd, source: "built-in",
        asOf: source?.asOf ?? "unknown", url: source?.url ?? null
      });
    }
    return { prices, file: this.shownFile(), problem };
  }

  /** Sets your price for a model and writes the file. Call it through changeStudioPrices, which keeps other processes out. */
  set(model: string, given: unknown, at: Date = new Date()): StudioPriceTable {
    const id = parseStudioPriceModel(model);
    const rates = parseStudioPriceRates(given);
    const rows = this.writable();
    rows.set(id, { ...rates, setAt: at.toISOString() });
    this.save(rows);
    return this.table();
  }

  /** Removes your price for a model (404 when you set none) and writes the file. Call it through changeStudioPrices. */
  remove(model: string): StudioPriceTable {
    const rows = this.writable();
    if (!rows.delete(model)) throw neverSet(model);
    this.save(rows);
    return this.table();
  }

  private writable(): Map<string, YourRow> {
    // Read the file even when its stamp is unchanged: a save within the same clock tick can keep both size and time.
    if (this.file !== undefined) this.loaded = { ...this.loaded, stamp: "unread" };
    const { rows, problem } = this.rows();
    if (problem !== null) {
      throw new StudioProtocolError("prices_file_invalid", `${problem} Fix it or remove it, then set the price again.`, 409, { file: this.shownFile() });
    }
    return new Map(rows);
  }

  private save(rows: ReadonlyMap<string, YourRow>): void {
    const body = { prices: Object.fromEntries([...rows].sort(([a], [b]) => a.localeCompare(b))) };
    if (this.file === undefined) { this.loaded = { rows: new Map(rows), problem: null, stamp: "" }; return; }
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    // Stamped before the rename, which keeps size and time: a file another process saves right after it reads as changed.
    const stamp = stampOf(temporary);
    renameSync(temporary, this.file);
    this.loaded = { rows: new Map(rows), problem: null, stamp };
  }

  /** Your rows as the file holds them now (read again when it changed). */
  private rows(): Loaded {
    if (this.file === undefined) return this.loaded;
    const stamp = stampOf(this.file);
    if (stamp === this.loaded.stamp) return this.loaded;
    this.loaded = stamp === "" ? { rows: new Map(), problem: null, stamp } : { ...readRows(this.file, this.shownFile()!), stamp };
    return this.loaded;
  }

  private shownFile(): string | null {
    if (this.file === undefined) return null;
    if (this.root === undefined) return this.file;
    const relative = path.relative(this.root, this.file);
    return relative.startsWith("..") || path.isAbsolute(relative) ? this.file : relative;
  }
}

/**
 * Runs one change to your prices (`set` or `remove`) while no other Omega process makes one. A change reads the file and
 * then writes all of it, so of two changes at the same moment the later write dropped the other's price. Reading a price
 * takes no lock. A lock left by a process that stopped is taken over.
 */
export async function changeStudioPrices(book: StudioPriceBook, change: () => StudioPriceTable, timeoutMs = 10_000): Promise<StudioPriceTable> {
  if (book.file === undefined) return change();
  mkdirSync(path.dirname(book.file), { recursive: true });
  let locked = false;
  try {
    return await withFileLock(`${book.file}.lock`, async () => { locked = true; return change(); }, { timeoutMs });
  } catch (error) {
    // Only the wait itself ends in an error without a code; a folder that cannot be written keeps its own error.
    if (locked || (error as NodeJS.ErrnoException).code !== undefined) throw error;
    throw new StudioProtocolError("storage_unavailable", `Another process is changing ${FILE}, so nothing was changed. Try again.`, 503);
  }
}

/**
 * Refuses (404) a model you set no price for, from the file as it is now and without the lock, so that the answer does not
 * wait for another process and creates nothing on disk. `remove` looks again under the lock.
 */
export function requireYourPrice(book: StudioPriceBook, model: string): void {
  if (book.file === undefined) return; // in memory there is no lock to wait for: `remove` answers at once
  if (!existsSync(book.file)) throw neverSet(model);
  const { rows, problem } = readRows(book.file, FILE);
  if (problem === null && !rows.has(model)) throw neverSet(model);
}

function neverSet(model: string): StudioProtocolError {
  return new StudioProtocolError("not_found", `You set no price for ${model}.`, 404, { model });
}

/** The file's identity for change detection (size and modification time), or "" when it does not exist. */
function stampOf(file: string): string {
  if (!existsSync(file)) return "";
  try { const stat = statSync(file); return `${stat.size}:${stat.mtimeMs}`; } catch { return ""; }
}

function readRows(file: string, shown: string): Omit<Loaded, "stamp"> {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); }
  catch { return { rows: new Map(), problem: `${shown} is not valid JSON.` }; }
  const prices = (parsed as { prices?: unknown } | null)?.prices;
  if (typeof prices !== "object" || prices === null || Array.isArray(prices)) {
    return { rows: new Map(), problem: `${shown} has no "prices" object.` };
  }
  const rows = new Map<string, YourRow>();
  for (const [model, value] of Object.entries(prices as Record<string, unknown>)) {
    try {
      const { setAt, ...rates } = (value ?? {}) as Record<string, unknown>;
      rows.set(parseStudioPriceModel(model), { ...parseStudioPriceRates(rates), setAt: typeof setAt === "string" ? setAt : "unknown" });
    } catch (error) {
      return { rows: new Map(), problem: `${shown}: the price for ${model} is not valid (${error instanceof Error ? error.message : String(error)}).` };
    }
  }
  return { rows, problem: null };
}
