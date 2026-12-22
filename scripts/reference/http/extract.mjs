#!/usr/bin/env node
/**
 * HTTP extractor (Lane B). Omega's open-source tree has no REST API: the only HTTP surface is the local
 * server of `omega web`, so this writes
 *
 *   <out>/http/omega-web.openapi.json   OpenAPI 3.1 of the 17 routes, from the source
 *   <out>/http/omega-ee.openapi.json    only with --openapi <file> (the omega-ee server document, copied
 *                                       through unchanged apart from key order)
 *
 * and exposes `localEndpoints()` for the CLI extractor, which attaches the routes to `omega web`.
 *   node scripts/reference/http/extract.mjs --out <dir> [--check] [--openapi <file>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stableJson } from "../cli/shard-io.mjs";
import { readExternalOpenApi, webOpenApi } from "./openapi.mjs";
import { readWebRoutes } from "./routes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function localEndpoints(repoRoot) {
  const { routes, problems } = readWebRoutes(repoRoot);
  return {
    routes,
    problems,
    endpoints: routes.map((r) => ({ method: r.method, path: r.path, ...(r.summary ? { summary: r.summary } : {}) }))
  };
}

export async function extract({ repoRoot, out, check = false, openapi } = {}) {
  const { routes, problems } = readWebRoutes(repoRoot);
  const version = JSON.parse(readFileSync(path.join(repoRoot, "packages", "cli", "package.json"), "utf8")).version;
  const files = [{ file: path.join(out, "http", "omega-web.openapi.json"), text: stableJson(webOpenApi({ routes, version })) }];
  let external;
  if (openapi) {
    external = readExternalOpenApi(openapi);
    files.push({ file: path.join(out, "http", "omega-ee.openapi.json"), text: stableJson(external.document) });
  }
  const stale = [];
  for (const { file, text } of files) {
    const previous = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (previous === text) continue;
    if (check) {
      stale.push({ file, reason: previous === undefined ? "missing" : "differs from regenerated output" });
      continue;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
  }
  return { routes, problems, stale, external, files: files.map((f) => f.file) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  if (!value("--out")) {
    process.stderr.write("usage: extract.mjs --out <dir> [--check] [--openapi <omega-ee openapi.json>]\n");
    process.exit(2);
  }
  const result = await extract({
    repoRoot: path.resolve(HERE, "..", "..", ".."),
    out: path.resolve(value("--out")),
    check: args.includes("--check"),
    openapi: value("--openapi") ? path.resolve(value("--openapi")) : undefined
  });
  process.stdout.write(`http: ${result.routes.length} omega web routes${result.external ? `, ${result.external.operations} omega-ee operations` : ""}\n`);
  if (result.stale.length > 0) {
    for (const item of result.stale) process.stderr.write(`STALE ${item.file}: ${item.reason}\n`);
    process.exit(1);
  }
}
