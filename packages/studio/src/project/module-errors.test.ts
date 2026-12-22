import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importLoadError } from "./module-errors.js";

// Node's own ERR_MODULE_NOT_FOUND for a relative import that resolved to a missing file.
function notFound(missing: string, importer: string): Error {
  return Object.assign(new Error(`Cannot find module '${missing}' imported from ${importer}`), {
    code: "ERR_MODULE_NOT_FOUND",
  });
}

describe("importLoadError for a .js import of a TypeScript source (omega dev, Node type stripping)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-module-errors-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("names the .ts source and the import to write when ./tools.js is missing but tools.ts exists (prod cli_crash fcda54b8)", () => {
    writeFileSync(path.join(root, "tools.ts"), "export const tools = [];\n");
    const error = importLoadError(
      notFound(path.join(root, "tools.js"), path.join(root, "quickstart.ts")),
      {
        id: "workflow",
        module: "./quickstart.ts",
        root,
      },
    );
    expect(error.code).toBe("module_failed");
    expect(error.message).toBe(
      'Entry "workflow": ./quickstart.ts imports ./tools.js, which does not exist; its TypeScript source ./tools.ts does. omega dev runs TypeScript with Node\'s type stripping, which does not map a .js import to the .ts file.',
    );
    expect(error.hint).toBe(
      'Import ./tools.ts instead of ./tools.js (TypeScript allows it with "allowImportingTsExtensions" and "noEmit" or "rewriteRelativeImportExtensions"), then restart omega dev.',
    );
  });

  it("maps .mjs to .mts and names those extensions", () => {
    writeFileSync(path.join(root, "util.mts"), "export {};\n");
    const mjs = importLoadError(notFound(path.join(root, "util.mjs"), path.join(root, "app.ts")), {
      id: "app",
      module: "./app.ts",
      root,
    });
    expect(mjs.hint).toContain("Import ./util.mts instead of ./util.mjs");
    expect(mjs.message).toContain("does not map a .mjs import to the .mts file");
  });

  it("never points at a .tsx source: the protected worker refuses .tsx (SOURCE_FORMAT_UNSUPPORTED)", () => {
    writeFileSync(path.join(root, "view.tsx"), "export {};\n");
    const error = importLoadError(notFound(path.join(root, "view.js"), path.join(root, "app.ts")), {
      id: "app",
      module: "./app.ts",
      root,
    });
    expect(error.hint).toBe("Fix the import path in that module.");
  });

  it("gives no TypeScript hint under node_modules, where Node does not strip types", () => {
    const dir = path.join(root, "node_modules", "pkg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "index.ts"), "export {};\n");
    const error = importLoadError(notFound(path.join(dir, "index.js"), path.join(root, "app.ts")), {
      id: "app",
      module: "./app.ts",
      root,
    });
    expect(error.hint).toBe("Fix the import path in that module.");
  });

  it("keeps the plain missing-file error when no TypeScript source exists", () => {
    const error = importLoadError(
      notFound(path.join(root, "tools.js"), path.join(root, "quickstart.ts")),
      {
        id: "workflow",
        module: "./quickstart.ts",
        root,
      },
    );
    expect(error).toEqual({
      code: "module_failed",
      message: 'Entry "workflow": ./quickstart.ts imports ./tools.js, which does not exist.',
      hint: "Fix the import path in that module.",
    });
  });

  it("still reports a missing package as missing_dependency", () => {
    const error = importLoadError(
      Object.assign(
        new Error(`Cannot find package 'zod' imported from ${path.join(root, "app.ts")}`),
        { code: "ERR_MODULE_NOT_FOUND" },
      ),
      { id: "app", module: "./app.ts", root },
    );
    expect(error.code).toBe("missing_dependency");
  });
});

describe("importLoadError for invalid JSON", () => {
  // Node's message for invalid JSON: the absolute file path, then V8's reason, which quotes the start of the content.
  function invalidJson(file: string): SyntaxError {
    return new SyntaxError(`${file}: Unexpected token 'S', "SECRET-CON"... is not valid JSON`);
  }
  const root = path.join(tmpdir(), "omega-module-errors-json", "project");

  it("names the file relative to the project and leaves out its content and the absolute path", () => {
    const error = importLoadError(invalidJson(path.join(root, "data", "broken.json")), { id: "workflow", module: "./flow.ts", root });
    expect(error).toEqual({
      code: "module_failed",
      message: 'Entry "workflow": ./flow.ts loads ./data/broken.json, which is not valid JSON.',
      hint: "Fix the JSON in ./data/broken.json, then save or restart omega dev."
    });
    expect(JSON.stringify(error)).not.toContain("SECRET");
    expect(JSON.stringify(error)).not.toContain(root);
  });

  it("names only the file name for a JSON file outside the project", () => {
    const error = importLoadError(invalidJson(path.join(path.dirname(root), "elsewhere", "settings.json")), { id: "workflow", module: "./flow.ts", root });
    expect(error.message).toBe('Entry "workflow": ./flow.ts loads settings.json, which is not valid JSON.');
    expect(JSON.stringify(error)).not.toContain("SECRET");
    expect(JSON.stringify(error)).not.toContain(path.dirname(root));
  });

  it("keeps the general message for a SyntaxError that is not about a JSON file", () => {
    const error = importLoadError(new SyntaxError("Unexpected identifier 'x'"), { id: "workflow", module: "./flow.ts", root });
    expect(error.message).toBe('Entry "workflow": importing ./flow.ts failed: SyntaxError: Unexpected identifier \'x\'');
  });
});
