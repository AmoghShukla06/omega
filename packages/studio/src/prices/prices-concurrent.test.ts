// Two `omega dev` servers on one project share prices.json. A price one of them sets while the other is changing the file
// must not be lost, and a change made right after a write must be read. The hooks stand for the other server (or an editor)
// arriving at that moment; `node:fs` is passed through otherwise.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioPriceBook } from "./price-book.js";

const arrive = vi.hoisted((): { before?: () => void; after?: () => void } => ({}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const once = (when: "before" | "after"): void => {
    const call = arrive[when];
    delete arrive[when];
    call?.();
  };
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (!to.endsWith("prices.json")) {
        actual.renameSync(from, to);
        return;
      }
      once("before");
      actual.renameSync(from, to);
      once("after");
    },
  };
});

const price = (rate: number) => ({ inputPerMillionUsd: rate, outputPerMillionUsd: rate });

describe("prices.json shared by two omega dev servers", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-studio-prices-shared-"));
    file = path.join(dir, "prices.json");
  });
  afterEach(() => {
    delete arrive.before;
    delete arrive.after;
    rmSync(dir, { recursive: true, force: true });
  });
  const server = () => StudioPriceBook.forStore(path.join(dir, "studio.sqlite"));
  const models = () =>
    Object.keys((JSON.parse(readFileSync(file, "utf8")) as { prices: object }).prices).sort();

  it("makes the other server wait while it writes, so neither price is lost", () => {
    const first = server(),
      second = server();
    let held: string | undefined;
    arrive.before = () => {
      held = readFileSync(`${file}.lock`, "utf8");
    };
    first.set("a:one", price(1));
    expect(held).toMatch(new RegExp(`^${String(process.pid)} `));
    second.set("b:two", price(2));
    first.set("a:three", price(3));
    second.remove("a:one");
    expect(models()).toEqual(["a:three", "b:two"]);
    expect(() => readFileSync(`${file}.lock`)).toThrow();
  });

  it("reads a change made right after its own write, and keeps it on the next one", () => {
    const first = server();
    arrive.after = () => {
      const body = JSON.parse(readFileSync(file, "utf8")) as { prices: Record<string, object> };
      writeFileSync(file, JSON.stringify({ prices: { ...body.prices, "by:hand": price(7) } }));
    };
    first.set("a:one", price(1));
    expect(first.priceOf("by:hand")).toEqual(price(7));
    first.set("a:two", price(2));
    expect(models()).toEqual(["a:one", "a:two", "by:hand"]);
  });

  it("reads the file again before it writes, even when size and time look the same", () => {
    const first = server(),
      second = server();
    first.set("a:one", price(1));
    second.set("b:one", price(1));
    first.set("c:one", price(1));
    expect(models()).toEqual(["a:one", "b:one", "c:one"]);
    expect(() => first.remove("d:one")).toThrow(/You set no price/);
    expect(() => readFileSync(`${file}.lock`)).toThrow();
  });
});
