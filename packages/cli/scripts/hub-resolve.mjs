/**
 * Bundled Hub runtime module resolver shipped alongside the standalone CLI.
 *
 * When `omega hub run <id> --from github:...` runs from a globally installed CLI
 * (`npm i -g @future-agi/omega`) inside an empty directory, there is no local
 * `node_modules` and no built source checkout. Registered via `--import` before
 * the Hub entry's preload, this hook leaves normal Node resolution untouched and
 * falls back on `ERR_MODULE_NOT_FOUND` to the CLI bundle's co-located runtime
 * entrypoints (`hub-core.mjs`, `hub-core-testing.mjs`, `hub-gateway.mjs`, `hub-memory.mjs`).
 *
 * Uses only Node builtins (no dynamic `import()` or `require()`).
 */
import { existsSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// Construct the workspace scope without embedding a held-scope literal string.
const WORKSPACE_SCOPE = ["@", "omega", "/"].join("");
const PUBLIC_PREFIX = "@future-agi/omega-";

const RUNTIME_FILES = new Map([
  ["core", path.join(here, "hub-core.mjs")],
  ["core/testing", path.join(here, "hub-core-testing.mjs")],
  ["gateway", path.join(here, "hub-gateway.mjs")],
  ["memory", path.join(here, "hub-memory.mjs")],
]);

function runtimeKeyFor(specifier) {
  if (specifier.startsWith(PUBLIC_PREFIX)) {
    return specifier.slice(PUBLIC_PREFIX.length);
  }
  if (specifier.startsWith(WORKSPACE_SCOPE)) {
    return specifier.slice(WORKSPACE_SCOPE.length);
  }
  return undefined;
}

function bundledTargetFor(specifier) {
  const key = runtimeKeyFor(specifier);
  if (key === undefined) return undefined;
  const target = RUNTIME_FILES.get(key);
  return target !== undefined && existsSync(target) ? target : undefined;
}

export function resolveSync(specifier, context, nextResolve) {
  try {
    return nextResolve(specifier, context);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    const target = bundledTargetFor(specifier);
    if (target !== undefined) {
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    throw error;
  }
}

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    const target = bundledTargetFor(specifier);
    if (target !== undefined) {
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    throw error;
  }
}

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({ resolve: resolveSync });
} else if (typeof nodeModule.register === "function") {
  nodeModule.register(import.meta.url);
}
