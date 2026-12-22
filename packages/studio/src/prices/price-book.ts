// The price table: one concern, storage. Studio's built-in prices are core's (OMEGA_KNOWN_MODEL_PRICES, with the day
// and page each was read from, below), and the prices you set live in `prices.json` beside the dev store
// (`.omega/studio/prices.json`), written atomically. A row you set wins over a built-in one for the same model. The
// file is read again whenever it changed on disk, so a hand edit applies to the next call recorded, and each change you
// make reads and writes it under its lock, so another server on the project keeps the price it just set. A file that is not
// valid JSON is never overwritten: the table says why, uses the built-in rows only, and a write is refused until the
// file is fixed or removed. A dev store in memory keeps your rows in memory.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { knownModelPrice, OMEGA_KNOWN_MODEL_PRICES, OMEGA_MODEL_LIST_PRICES } from "@omega/core";
import {
  parseStudioPriceModel, parseStudioPriceRates, StudioProtocolError, type StudioModelPrice, type StudioPriceRates, type StudioPriceTable
} from "@omega/studio-protocol";
import { withStudioFileLock } from "../datasets/files.js";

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

  /** Sets your price for a model and writes the file. */
  set(model: string, given: unknown, at: Date = new Date()): StudioPriceTable {
    const id = parseStudioPriceModel(model);
    const rates = parseStudioPriceRates(given);
    return this.change((rows) => { rows.set(id, { ...rates, setAt: at.toISOString() }); });
  }

  /** Removes your price for a model (404 when you set none) and writes the file. */
  remove(model: string): StudioPriceTable {
    return this.change((rows) => {
      if (!rows.delete(model)) throw new StudioProtocolError("not_found", `You set no price for ${model}.`, 404, { model });
    });
  }

  /** Applies `edit` to the rows the file holds now and writes them, holding the file's lock from the read to the write. */
  private change(edit: (rows: Map<string, YourRow>) => void): StudioPriceTable {
    const apply = (): StudioPriceTable => {
      const rows = this.writable();
      edit(rows);
      this.save(rows);
      return this.table();
    };
    if (this.file === undefined) return apply();
    return withStudioFileLock(this.file, () => {
      this.loaded = { ...this.loaded, stamp: "read again" };
      return apply();
    });
  }

  private writable(): Map<string, YourRow> {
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
    const stamp = stampOf(temporary); // the rename keeps it; taken after the rename, it could be that of a hand edit made since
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

/** The file's identity for change detection (size, modification time and inode), or "" when it does not exist. */
function stampOf(file: string): string {
  if (!existsSync(file)) return "";
  try { const stat = statSync(file); return `${stat.size}:${stat.mtimeMs}:${stat.ino}`; } catch { return ""; }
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
