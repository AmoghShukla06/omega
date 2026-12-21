// One definition of the page's "initial" bytes (build/budgets.mjs), used by the build guard and quoted in the README:
// index.html, the entry script, all its static imports (transitive), every chunk the page preloads (modulepreload) with
// its static imports, and the stylesheets the page links, each gzipped at level 9.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import * as budgets from "../../build/budgets.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const appDir = path.join(packageRoot, "dist", "app");

type InitialFiles = (metafile: unknown, entry: string, preloads?: readonly string[]) => Set<string>;
const exported = budgets as unknown as { initialFiles?: InitialFiles; INITIAL_DEFINITION?: string };

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

describe("the initial-bytes definition", () => {
  it("is exported once, as code and as one paragraph that names gzip level 9", () => {
    expect(typeof exported.initialFiles, "initialFiles exported from build/budgets.mjs").toBe(
      "function",
    );
    expect(
      typeof exported.INITIAL_DEFINITION,
      "INITIAL_DEFINITION exported from build/budgets.mjs",
    ).toBe("string");
    const text = exported.INITIAL_DEFINITION ?? "";
    for (const part of [
      "index.html",
      "entry script",
      "static imports",
      "modulepreload",
      "stylesheet",
      "gzip",
      "level 9",
    ]) {
      expect(text, part).toContain(part);
    }
    expect(text).not.toMatch(/\n/);
  });

  it("takes the entry, its transitive static imports, each preload with its static imports, and the entry style", () => {
    const metafile = {
      outputs: {
        "dist/app/assets/main-E.js": {
          entryPoint: "src/app/main.tsx",
          cssBundle: "dist/app/assets/main-E.css",
          imports: [
            { path: "dist/app/assets/chunk-A.js", kind: "import-statement" },
            { path: "dist/app/assets/chunk-LAZY.js", kind: "dynamic-import" },
            { path: "dist/app/assets/chunk-PRE.js", kind: "dynamic-import" },
            { path: "dist/app/assets/Inter-X.woff2", kind: "file-loader" },
          ],
        },
        "dist/app/assets/chunk-A.js": {
          imports: [{ path: "dist/app/assets/chunk-B.js", kind: "import-statement" }],
        },
        "dist/app/assets/chunk-B.js": {
          imports: [{ path: "dist/app/assets/chunk-LAZY2.js", kind: "dynamic-import" }],
        },
        "dist/app/assets/chunk-PRE.js": {
          imports: [{ path: "dist/app/assets/chunk-C.js", kind: "import-statement" }],
        },
        "dist/app/assets/chunk-C.js": { imports: [] },
        "dist/app/assets/chunk-LAZY.js": {
          imports: [{ path: "dist/app/assets/chunk-D.js", kind: "import-statement" }],
        },
        "dist/app/assets/chunk-LAZY2.js": { imports: [] },
        "dist/app/assets/chunk-D.js": { imports: [] },
        "dist/app/assets/main-E.css": {
          imports: [{ path: "dist/app/assets/Inter-X.woff2", kind: "url-token" }],
        },
        "dist/app/assets/Inter-X.woff2": { imports: [] },
      },
    };
    const files = exported.initialFiles?.(metafile, "dist/app/assets/main-E.js", [
      "dist/app/assets/chunk-PRE.js",
    ]);
    expect([...(files ?? [])].sort()).toEqual([
      "dist/app/assets/chunk-A.js",
      "dist/app/assets/chunk-B.js",
      "dist/app/assets/chunk-C.js",
      "dist/app/assets/chunk-PRE.js",
      "dist/app/assets/main-E.css",
      "dist/app/assets/main-E.js",
    ]);
  });

  it("is the sentence the README's Build section quotes", () => {
    const readme = squash(readFileSync(path.join(packageRoot, "README.md"), "utf8"));
    const build = readme.slice(readme.indexOf("## Build"), readme.indexOf("## Tests"));
    expect(build).toContain(
      squash(exported.INITIAL_DEFINITION ?? "INITIAL_DEFINITION is not exported"),
    );
  });
});

// The built page (pnpm --filter @omega/studio-ui build) measured from its own files: index.html names the entry
// script, the preloads and the stylesheets; each built chunk names its static imports.
describe.skipIf(!existsSync(path.join(appDir, "asset-manifest.json")))(
  "the built page's initial files",
  () => {
    const html = readFileSync(path.join(appDir, "index.html"), "utf8");
    const manifest = JSON.parse(readFileSync(path.join(appDir, "asset-manifest.json"), "utf8")) as {
      files: Array<{ name: string; gzipBytes: number; initial: boolean }>;
      budgets: { initialGzipBytes: number; totalGzipBytes: number };
    };
    const asset = (href: string) => href.replace(/^\/assets\//, "");
    const attr = (pattern: RegExp) =>
      [...html.matchAll(pattern)].map((match) => asset(match[1] ?? ""));
    const scripts = attr(/<script(?: id="studio-module")? type="module" src="([^"]+)"/g);
    const preloads = attr(/<link rel="modulepreload" href="([^"]+)"/g);
    const styles = attr(/<link rel="stylesheet" href="([^"]+)"/g);
    const staticImports = (name: string) => {
      const code = readFileSync(path.join(appDir, "assets", name), "utf8");
      // `import"./x.js"`, `import{a}from"./x.js"`, `import*as a from"./x.js"`, `export{a}from"./x.js"`; not `import("./x.js")`.
      return [...code.matchAll(/(?:\bimport\s*|\bfrom\s*)"\.\/([\w-]+\.js)"/g)].map(
        (match) => match[1] ?? "",
      );
    };

    it("equals the entry script with its transitive static imports, the preloads and the linked stylesheets", () => {
      expect(scripts).toHaveLength(1);
      expect(styles.length).toBeGreaterThan(0);
      const expected = new Set<string>(styles);
      const queue = [...scripts, ...preloads];
      while (queue.length > 0) {
        const name = queue.shift() ?? "";
        if (expected.has(name)) continue;
        expected.add(name);
        queue.push(...staticImports(name));
      }
      const initial = manifest.files.filter((file) => file.initial).map((file) => file.name);
      expect(new Set(initial)).toEqual(expected);
      const indexGzip = gzipSync(Buffer.from(html), { level: 9 }).byteLength;
      const sum = manifest.files
        .filter((file) => expected.has(file.name))
        .reduce((total, file) => total + file.gzipBytes, 0);
      expect(manifest.budgets.initialGzipBytes).toBe(indexGzip + sum);
      expect(manifest.budgets.totalGzipBytes).toBe(
        indexGzip + manifest.files.reduce((total, file) => total + file.gzipBytes, 0),
      );
    });
  },
);
