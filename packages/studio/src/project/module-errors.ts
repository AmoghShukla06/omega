// Import failures as named load errors. A package the module imports but the project has not installed
// becomes one `missing_dependency` error that names the package and says how to install it, rather than a
// resolver stack trace.

import { existsSync } from "node:fs";
import path from "node:path";
import type { StudioEntryLoadError } from "@omega/studio-protocol";

const OMEGA_CORE_PACKAGES = new Set(["@future-agi/omega-core", "@omega/core"]);

export function importLoadError(error: unknown, entry: { readonly id: string; readonly module: string; readonly root: string }): StudioEntryLoadError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
    const pkg = message.match(/Cannot find package '([^']+)'/)?.[1];
    if (pkg !== undefined) {
      const hint = OMEGA_CORE_PACKAGES.has(pkg)
        ? `Install it (for example \`pnpm add ${pkg}\` or \`npm install ${pkg}\`), or in an Omega source checkout scaffold with \`omega init\` (or link \`@omega/core\` to the checkout's \`packages/core\`), then restart omega dev.`
        : `Install it (for example \`pnpm add ${pkg}\` or \`npm install ${pkg}\`), then restart omega dev.`;
      return {
        code: "missing_dependency",
        message: `Entry "${entry.id}" needs the package "${pkg}", which is not installed in this project (imported from ${entry.module}).`,
        hint
      };
    }
    const file = message.match(/Cannot find module '([^']+)'/)?.[1];
    if (file !== undefined) {
      const shown = path.isAbsolute(file) ? `./${path.relative(entry.root, file).split(path.sep).join("/")}` : file;
      const source = path.isAbsolute(file) ? typeScriptSourceOf(file) : undefined;
      if (source !== undefined) {
        // tsc's NodeNext style (`./tools.js` for tools.ts) works under tsx, not under Node's type stripping, which
        // omega dev runs TypeScript with: the file the import names really is missing, its source is not.
        const sourceShown = `${shown.slice(0, shown.length - path.extname(file).length)}${path.extname(source)}`;
        return {
          code: "module_failed",
          message: `Entry "${entry.id}": ${entry.module} imports ${shown}, which does not exist; its TypeScript source ${sourceShown} does. omega dev runs TypeScript with Node's type stripping, which does not map a ${path.extname(file)} import to the ${path.extname(source)} file.`,
          hint: `Import ${sourceShown} instead of ${shown} (TypeScript allows it with "allowImportingTsExtensions" and "noEmit" or "rewriteRelativeImportExtensions"), then restart omega dev.`
        };
      }
      return {
        code: "module_failed",
        message: `Entry "${entry.id}": ${entry.module} imports ${shown}, which does not exist.`,
        hint: "Fix the import path in that module."
      };
    }
  }
  // Node reports invalid JSON as a SyntaxError whose message starts with the file's absolute path and quotes the start of
  // its content. This message can reach crash telemetry, so name the file relative to the project and leave the content out.
  if (error instanceof Error && error.name === "SyntaxError") {
    const file = message.match(/^(.+\.json): /)?.[1];
    if (file !== undefined) {
      const relative = path.relative(entry.root, file);
      const inside = path.isAbsolute(file) && relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
      const shown = inside ? `./${relative.split(path.sep).join("/")}` : path.basename(file);
      return {
        code: "module_failed",
        message: `Entry "${entry.id}": ${entry.module} loads ${shown}, which is not valid JSON.`,
        hint: `Fix the JSON in ${shown}, then save or restart omega dev.`
      };
    }
  }
  const firstLine = message.split("\n")[0] ?? message;
  return {
    code: "module_failed",
    message: `Entry "${entry.id}": importing ${entry.module} failed: ${error instanceof Error ? `${error.name}: ` : ""}${firstLine}`,
    hint: null
  };
}

/**
 * The TypeScript file a missing `.js`/`.mjs`/`.cjs` import stands for, when exactly that source exists beside it.
 * Only the extensions the protected worker loads: it refuses `.tsx` (SOURCE_FORMAT_UNSUPPORTED), and Node does not
 * strip types under node_modules, so pointing at either would trade this error for a worse one.
 */
const TYPESCRIPT_SOURCES: Readonly<Record<string, readonly string[]>> = { ".js": [".ts"], ".mjs": [".mts"], ".cjs": [".cts"] };

function typeScriptSourceOf(missing: string): string | undefined {
  if (missing.split(/[\\/]/).includes("node_modules")) return undefined;
  const extension = path.extname(missing);
  const stem = missing.slice(0, missing.length - extension.length);
  return (TYPESCRIPT_SOURCES[extension] ?? []).map((candidate) => `${stem}${candidate}`).find((candidate) => existsSync(candidate));
}
