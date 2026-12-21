/**
 * repair r8 (P3-a): the floor-off entry `screenUntrustedToolResultWithoutFloor` is a test-only export of
 * untrusted-tool-result-screen.ts. No public entry of `@omega/core` may carry it: not the package index, not any other
 * subpath of the package.json `exports` map (every subpath and wildcard, every condition), and no api-report of the
 * package may name it.
 *
 * Each `exports` target is a built file under ./dist; the test imports the source module it is built from (src/X.ts for
 * dist/X.js, the layout of tsconfig's rootDir and outDir) and checks that no export of it is the floor-off entry, by
 * name or by value (a renamed re-export, or one inside a re-exported namespace, is caught too).
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { screenUntrustedToolResultWithoutFloor } from "./untrusted-tool-result-screen.js";

const NAME = "screenUntrustedToolResultWithoutFloor";
const SRC = dirname(fileURLToPath(import.meta.url));
const PACKAGE = dirname(SRC);
const REPORTS = join(PACKAGE, "..", "..", "api-reports", "core");

const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")) as { exports?: unknown; main?: unknown; types?: unknown };

/** Every target string of an `exports` value (a string, an array of fallbacks, or an object of conditions), each with its condition path. */
function targets(value: unknown, path: string[] = []): { readonly target: string; readonly conditions: readonly string[] }[] {
  if (typeof value === "string") return [{ target: value, conditions: path }];
  if (Array.isArray(value)) return value.flatMap((item) => targets(item, path));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => targets(item, [...path, key]));
  return [];
}

/** The files under `root` (relative, with `/`), recursively. */
function files(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

/**
 * The source module a `./dist/...` target is built from, for every file the target matches. A target with `*` matches
 * each built module (X.js and X.d.ts of a source module X.ts the build emits) whose path fits the pattern, every `*`
 * standing for the same non-empty string, as Node substitutes one capture at each `*` of a target.
 */
function sourcesOf(target: string): string[] {
  expect(target, `an exports target outside ./dist: ${target}`).toMatch(/^\.\/dist\//);
  const built = target.slice("./dist/".length);
  const toSource = (file: string): string => file.replace(/\.d\.ts$/, ".ts").replace(/\.js$/, ".ts");
  if (!built.includes("*")) return [toSource(built)];
  const escape = (part: string): string => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const parts = built.split("*").map(escape);
  const pattern = new RegExp(`^${parts[0]}(.+)${parts.slice(1).join("\\1")}$`);
  return files(SRC)
    .filter((file) => file.endsWith(".ts") && !/\.(test|child|d)\.ts$/.test(file))
    .filter((file) => pattern.test(file.replace(/\.ts$/, ".js")) || pattern.test(file.replace(/\.ts$/, ".d.ts")));
}

/** The export names under which `loaded` carries the floor-off entry: by name or by value, also inside a re-exported namespace. */
function carried(loaded: Record<string, unknown>, prefix = "", seen = new Set<unknown>()): string[] {
  if (seen.has(loaded)) return [];
  seen.add(loaded);
  const out: string[] = [];
  for (const [name, exported] of Object.entries(loaded)) {
    if (name === NAME || exported === screenUntrustedToolResultWithoutFloor) out.push(`${prefix}${name}`);
    else if (Object.prototype.toString.call(exported) === "[object Module]") out.push(...carried(exported as Record<string, unknown>, `${prefix}${name}.`, seen));
  }
  return out;
}

const entries = Object.entries(
  typeof manifest.exports === "string" || Array.isArray(manifest.exports) ? { ".": manifest.exports } : ((manifest.exports ?? {}) as Record<string, unknown>)
);

describe("the floor-off entry is not a public export of @omega/core", () => {
  it("the package.json exports map has entries, and the index is one of them", () => {
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.map(([subpath]) => subpath)).toContain(".");
    const root = targets(entries.find(([subpath]) => subpath === ".")?.[1]).find(({ conditions }) => conditions.includes("import"));
    expect(root?.target, "the package's root import is the index").toBe("./dist/index.js");
  });

  it("no exports subpath (every subpath, wildcard and condition) carries it, by name or by value", async () => {
    const carriers: string[] = [];
    let modules = 0;
    for (const [subpath, value] of entries) {
      // A null target blocks the subpath (it exposes nothing); every other entry has a target.
      if (value === null) continue;
      const found = targets(value);
      expect(found.length, `exports["${subpath}"] has a target`).toBeGreaterThan(0);
      for (const { target, conditions } of found) {
        const sources = sourcesOf(target);
        if (subpath.includes("*")) expect(sources.length, `exports["${subpath}"] (${target}) matches a source module`).toBeGreaterThan(0);
        for (const source of sources) {
          const file = join(SRC, source);
          expect(existsSync(file), `exports["${subpath}"] ${conditions.join(".")} -> ${target}: its source ${source} exists`).toBe(true);
          const loaded = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
          modules += 1;
          for (const name of carried(loaded)) carriers.push(`exports["${subpath}"] ${conditions.join(".")} -> ${source}: ${name}`);
        }
      }
    }
    expect(modules).toBeGreaterThan(0);
    expect(carriers, "public entries that carry the floor-off entry").toEqual([]);
  }, 300_000);

  it("the index source names it in no export statement", () => {
    const index = readFileSync(join(SRC, "index.ts"), "utf8");
    expect(index).not.toMatch(new RegExp(`\\b${NAME}\\b`));
  });

  it("no api-report of @omega/core names it", () => {
    const reports = files(REPORTS).filter((file) => file.endsWith(".api.md"));
    expect(reports, "api-reports/core holds the index report").toContain("index.api.md");
    const naming = reports.filter((file) => new RegExp(`\\b${NAME}\\b`).test(readFileSync(join(REPORTS, file), "utf8")));
    expect(naming, "api-reports that name the floor-off entry").toEqual([]);
  });
});
