// Every place a shipped file loads a module at run time, and whether the name it loads can be a
// third-party-held one.
//
// The module specifier rewrite (rewrite-specifiers.mjs) and the bundle's inlining only see specifiers
// they can read. A call whose argument is computed — `import(specifier)` over an array of names —
// survives both, and Node resolves it from wherever the package is installed: the user's node_modules
// or a global prefix. That is how the published CLI ran a stranger's `@omega/core` on every command
// (C-CLI-DIST verify 3). This scanner walks each file's syntax tree (TypeScript's parser, so comments
// and strings are never mistaken for calls) and finds:
//   import(x)                     dynamic import
//   require(x), __require(x), require2(x), createRequire(...)(x)
//   require.resolve(x), createRequire(...).resolve(x), import.meta.resolve(x)
// An argument is a literal (a string, or an identifier bound by `const name = "literal"` in an
// enclosing scope): a literal under a held name is refused. Anything else is computed, and must match
// a reviewed entry below exactly as many times as the entry says, the same discipline as
// HELD_TEXT_OWED in held-text-lint.mjs: a new computed site, or a reviewed one that moved or multiplied,
// fails the build until someone reads it.
//
// Code held in a string is not parsed (core's quality-gated evaluator runs `eval: true` worker source
// whose `import(workerData.evaluatorUrl)` gets file URLs from its host): held-text-lint.mjs's HELD_CODE lint
// covers strings, and refuses a held name written into one as `import("@omega/...")` or `from "@omega/..."`.

import { loadTypeScript } from "./rewrite-specifiers.mjs";

export const HELD_PREFIX = "@omega/";

const REQUIRE_NAME = /^(?:__)?require\d*$/;
const CREATE_REQUIRE = /^(?:__omega)?[cC]reateRequire\d*$/;

/**
 * Computed load sites in a library that were read and judged safe, keyed by the source module they come
 * from (the file's path inside the package) and the library's workspace name. The bundled Omega CLI
 * has no entries: load-sites.mjs allows its computed loads only inside its one resolver. Adapter-kit
 * CLIs below load the module explicitly selected by the caller, not an Omega runtime dependency.
 * Their `file` and one-based `line` pin the physical package-relative file and reviewed call site in
 * TypeScript's emitted output. Both the physical file and module identity must match exactly: an
 * esbuild banner or a suffix-equivalent path cannot move these exceptions. Moving a call needs review.
 * Entries without `file` retain source-module matching for bundled libraries.
 */
export const REVIEWED_COMPUTED_IMPORTS = Object.freeze([
  {
    artifact: "@omega/memory",
    module: "memory-optional-dependency.js",
    call: "import",
    argument: "spec.packageName",
    count: 1,
    reason: "the optional native backends' own package names, fixed in each backend (@lancedb/lancedb, kuzu, faiss-napi), installed by the user on purpose"
  },
  {
    artifact: "@omega/code-worker-adapter",
    file: "dist/cli.js",
    module: "dist/cli.js",
    line: 122,
    call: "import",
    argument: "moduleUrl",
    count: 1,
    reason: "loadKitExport loads the caller's explicit <kit-module> argument to omega-code-worker-adapter-kit (path, URL or package name), not an Omega runtime dependency"
  },
  {
    artifact: "@omega/model-provider-adapter",
    file: "dist/cli.js",
    module: "dist/cli.js",
    line: 77,
    call: "import",
    argument: "moduleUrl",
    count: 1,
    reason: "loadKitExport loads the caller's explicit <kit-module> argument to omega-model-provider-kit (path, URL or package name), not an Omega runtime dependency"
  },
  {
    artifact: "@omega/realtime-adapter",
    file: "dist/cli.js",
    module: "dist/cli.js",
    line: 85,
    call: "import",
    argument: "moduleUrl",
    count: 1,
    reason: "loadKitExport loads the caller's explicit <kit-module> argument to omega-realtime-provider-kit (path, URL or package name), not an Omega runtime dependency"
  },
  {
    artifact: "@omega/robotics-adapter",
    file: "dist/cli.js",
    module: "dist/cli.js",
    line: 69,
    call: "import",
    argument: "moduleUrl",
    count: 1,
    reason: "loadKitExport loads the caller's explicit <kit-module> argument to omega-robotics-provider-kit (path, URL or package name), not an Omega runtime dependency"
  },
  {
    artifact: "@omega/workflow-runtime-adapter",
    file: "dist/cli.js",
    module: "dist/cli.js",
    line: 66,
    call: "import",
    argument: "moduleUrl",
    count: 1,
    reason: "loadKitExport loads the caller's explicit <kit-module> argument to omega-workflow-runtime-provider-kit (path, URL or package name), not an Omega runtime dependency"
  },
  {
    artifact: "@omega/core",
    file: "dist/testing/credential-custody-fake.js",
    module: "dist/testing/credential-custody-fake.js",
    line: 1650,
    call: "import",
    argument: "moduleUrl.href",
    count: 1,
    reason: "the testing fake re-imports its own sibling ../credential-custody-refusal.js (a URL relative to import.meta.url inside the package, made unique with a query) to get a separate module instance; it never resolves a name from the user's tree"
  },
  {
    "artifact": "@omega/studio",
    "file": "dist/module-scope.js",
    "module": "dist/module-scope.js",
    "line": 273,
    "call": "resolve",
    "argument": "reference",
    "count": 1,
    "reason": "resolves a user project module reference inside cwd after refuseHeldName(reference)"
  },
  {
    "artifact": "@omega/studio",
    "file": "dist/module-scope.js",
    "module": "dist/module-scope.js",
    "line": 285,
    "call": "import",
    "argument": "userModuleUrl(reference, cwd)",
    "count": 1,
    "reason": "imports a validated file: URL for the user's project entry module"
  },
  {
    "artifact": "@omega/studio",
    "file": "dist/module-scope.js",
    "module": "dist/module-scope.js",
    "line": 296,
    "call": "import",
    "argument": "url",
    "count": 1,
    "reason": "imports an admitted file: URL after verifying new URL(url).protocol === \"file:\""
  },
  {
    "artifact": "@omega/studio",
    "file": "dist/module-scope.js",
    "module": "dist/module-scope.js",
    "line": 340,
    "call": "resolve",
    "argument": "name",
    "count": 1,
    "reason": "resolves an optional project dependency relative to the project manifest after refuseHeldPath"
  },
  {
    "artifact": "@omega/studio",
    "file": "dist/module-scope.js",
    "module": "dist/module-scope.js",
    "line": 487,
    "call": "import",
    "argument": "url",
    "count": 1,
    "reason": "loads Studio's own native worker core via a verified file: URL"
  },
  {
    "artifact": "@omega/studio",
    "file": "dist/module-scope.js",
    "module": "dist/module-scope.js",
    "line": 871,
    "call": "import",
    "argument": "publishedUrl",
    "count": 1,
    "reason": "loads a verified file: URL for the published core package namespace inside the admitted worker"
  },
  {
    "artifact": "@omega/studio",
    "file": "dist/ui/bundle.js",
    "module": "dist/ui/bundle.js",
    "line": 17,
    "call": "resolve",
    "argument": "specifier",
    "count": 1,
    "reason": "resolves React/ReactDOM from the fixed 5-entry REACT_RESOLVERS allowlist relative to studio-ui"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/adapters/claude-agent-sdk.js",
    "module": "dist/adapters/claude-agent-sdk.js",
    "line": 156,
    "call": "resolve",
    "argument": "IMPORT_ROOTS[0]",
    "count": 1,
    "reason": "resolves the project's installed @anthropic-ai/claude-agent-sdk relative to the user module file before verifying exact package name and version"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/adapters/claude-agent-sdk.js",
    "module": "dist/adapters/claude-agent-sdk.js",
    "line": 159,
    "call": "import",
    "argument": "pathToFileURL(resolved).href",
    "count": 1,
    "reason": "loads the verified project-local @anthropic-ai/claude-agent-sdk file URL"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/adapters/langgraph-js.js",
    "module": "dist/adapters/langgraph-js.js",
    "line": 40,
    "call": "resolve",
    "argument": "`${name}/package.json`",
    "count": 1,
    "reason": "resolves the project's installed @langchain/langgraph package manifest relative to module.__file__"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/adapters/langgraph-js.js",
    "module": "dist/adapters/langgraph-js.js",
    "line": 48,
    "call": "import",
    "argument": "pathToFileURL(destination).href",
    "count": 1,
    "reason": "loads the containment-checked @langchain/langgraph export entry via file URL"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/adapters/mastra.js",
    "module": "dist/adapters/mastra.js",
    "line": 20,
    "call": "import",
    "argument": "pathToFileURL(resolve(dirname(packageFile), target)).href",
    "count": 1,
    "reason": "loads the project's installed @mastra/core ./agent ESM export via file URL"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/adapters/vercel-ai.js",
    "module": "dist/adapters/vercel-ai.js",
    "line": 25,
    "call": "import",
    "argument": "pathToFileURL(createRequire(module.__file__).resolve('ai')).href",
    "count": 1,
    "reason": "loads the project's installed Vercel AI SDK relative to module.__file__ via file URL"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/registry.mjs",
    "module": "dist/registry.mjs",
    "line": 62,
    "call": "import",
    "argument": "pathToFileURL(file).href",
    "count": 1,
    "reason": "loads trusted non-symlink adapter modules located beside registry.mjs via file URL"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/registry.mjs",
    "module": "dist/registry.mjs",
    "line": 128,
    "call": "import",
    "argument": "pathToFileURL(plan.file).href",
    "count": 1,
    "reason": "loads a verified project entry file selected by the bridge discovery plan via file URL"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/registry.mjs",
    "module": "dist/registry.mjs",
    "line": 154,
    "call": "import",
    "argument": "pathToFileURL(file).href",
    "count": 1,
    "reason": "loads a realpath-verified project entry file matching an installed adapter via file URL"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/registry.mjs",
    "module": "dist/registry.mjs",
    "line": 183,
    "call": "import",
    "argument": "pathToFileURL(file).href",
    "count": 1,
    "reason": "loads a LangGraph JS graph module file explicitly declared in langgraph.json via file URL"
  },
  {
    "artifact": "@omega/bridge-runtime-node",
    "file": "dist/runtime.mjs",
    "module": "dist/runtime.mjs",
    "line": 34,
    "call": "import",
    "argument": "pathToFileURL(file).href",
    "count": 1,
    "reason": "loads the explicit project-contained callable target module verified with realpathSync via file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/adapters/claude-agent-sdk.js",
    "module": "dist/node_runtime/adapters/claude-agent-sdk.js",
    "line": 156,
    "call": "resolve",
    "argument": "IMPORT_ROOTS[0]",
    "count": 1,
    "reason": "resolves the project's installed @anthropic-ai/claude-agent-sdk relative to the user module file before verifying exact package name and version"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/adapters/claude-agent-sdk.js",
    "module": "dist/node_runtime/adapters/claude-agent-sdk.js",
    "line": 159,
    "call": "import",
    "argument": "pathToFileURL(resolved).href",
    "count": 1,
    "reason": "loads the verified project-local @anthropic-ai/claude-agent-sdk file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/adapters/langgraph-js.js",
    "module": "dist/node_runtime/adapters/langgraph-js.js",
    "line": 40,
    "call": "resolve",
    "argument": "`${name}/package.json`",
    "count": 1,
    "reason": "resolves the project's installed @langchain/langgraph package manifest relative to module.__file__"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/adapters/langgraph-js.js",
    "module": "dist/node_runtime/adapters/langgraph-js.js",
    "line": 48,
    "call": "import",
    "argument": "pathToFileURL(destination).href",
    "count": 1,
    "reason": "loads the containment-checked @langchain/langgraph export entry via file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/adapters/mastra.js",
    "module": "dist/node_runtime/adapters/mastra.js",
    "line": 20,
    "call": "import",
    "argument": "pathToFileURL(resolve(dirname(packageFile), target)).href",
    "count": 1,
    "reason": "loads the project's installed @mastra/core ./agent ESM export via file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/adapters/vercel-ai.js",
    "module": "dist/node_runtime/adapters/vercel-ai.js",
    "line": 25,
    "call": "import",
    "argument": "pathToFileURL(createRequire(module.__file__).resolve('ai')).href",
    "count": 1,
    "reason": "loads the project's installed Vercel AI SDK relative to module.__file__ via file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/registry.mjs",
    "module": "dist/node_runtime/registry.mjs",
    "line": 62,
    "call": "import",
    "argument": "pathToFileURL(file).href",
    "count": 1,
    "reason": "loads trusted non-symlink adapter modules located beside registry.mjs via file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/registry.mjs",
    "module": "dist/node_runtime/registry.mjs",
    "line": 128,
    "call": "import",
    "argument": "pathToFileURL(plan.file).href",
    "count": 1,
    "reason": "loads a verified project entry file selected by the bridge discovery plan via file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/registry.mjs",
    "module": "dist/node_runtime/registry.mjs",
    "line": 154,
    "call": "import",
    "argument": "pathToFileURL(file).href",
    "count": 1,
    "reason": "loads a realpath-verified project entry file matching an installed adapter via file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/registry.mjs",
    "module": "dist/node_runtime/registry.mjs",
    "line": 183,
    "call": "import",
    "argument": "pathToFileURL(file).href",
    "count": 1,
    "reason": "loads a LangGraph JS graph module file explicitly declared in langgraph.json via file URL"
  },
  {
    "artifact": "@omega/studio-adapter-bridge",
    "file": "dist/node_runtime/runtime.mjs",
    "module": "dist/node_runtime/runtime.mjs",
    "line": 34,
    "call": "import",
    "argument": "pathToFileURL(file).href",
    "count": 1,
    "reason": "loads the explicit project-contained callable target module verified with realpathSync via file URL"
  }
]);

function stringValue(ts, node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

/** The literal a `const name = "..."` in an enclosing scope binds `name` to, if exactly that. */
function constLiteral(ts, identifier) {
  const name = identifier.text;
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) ? scope.statements : undefined;
    if (!statements) continue;
    for (const statement of statements) {
      if (!ts.isVariableStatement(statement)) continue;
      if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
          return declaration.initializer ? stringValue(ts, declaration.initializer) : undefined;
        }
      }
    }
  }
  return undefined;
}

/** The literal text an argument starts with, when it is a concatenation or template with a literal head. */
function literalHead(ts, node) {
  if (ts.isTemplateExpression(node)) return node.head.text;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return stringValue(ts, node.left) ?? literalHead(ts, node.left);
  }
  if (ts.isParenthesizedExpression(node)) return literalHead(ts, node.expression);
  return undefined;
}

function isCreateRequireCall(ts, node) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && CREATE_REQUIRE.test(node.expression.text);
}

/** "import" | "require" | "resolve" for a call that loads or resolves a module, else undefined. */
function loadKind(ts, call) {
  const callee = call.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return "import";
  if (ts.isIdentifier(callee) && REQUIRE_NAME.test(callee.text)) return "require";
  if (isCreateRequireCall(ts, callee)) return "require";
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve") {
    const target = callee.expression;
    if (ts.isIdentifier(target) && REQUIRE_NAME.test(target.text)) return "resolve";
    if (isCreateRequireCall(ts, target)) return "resolve";
    if (ts.isMetaProperty(target) && target.keywordToken === ts.SyntaxKind.ImportKeyword) return "resolve";
  }
  return undefined;
}

/** Banner offsets esbuild writes before each inlined module: `// packages/core/dist/x.js`. */
function moduleBanners(text) {
  const banners = [];
  for (const match of text.matchAll(/^\/\/ ((?:packages|node_modules)\/\S+)$/gm)) banners.push({ at: match.index, module: match[1] });
  return banners;
}

function moduleAt(banners, position, fallback) {
  let found = fallback;
  for (const banner of banners) {
    if (banner.at > position) break;
    found = banner.module;
  }
  return found;
}

/**
 * Every module load in one file. Returns `{ call, argument, literal?, module, line }` per site:
 * `literal` is set when the name is known; `argument` is the source text when it is computed.
 */
export function runtimeLoadSites(text, file, ts = loadTypeScript()) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const banners = moduleBanners(text);
  const sites = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const call = loadKind(ts, node);
      if (call !== undefined && node.arguments.length > 0) {
        const argument = node.arguments[0];
        const literal = stringValue(ts, argument) ?? (ts.isIdentifier(argument) ? constLiteral(ts, argument) : undefined);
        const position = node.getStart(source);
        sites.push({
          call,
          argument: argument.getText(source).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim(),
          ...(literal !== undefined ? { literal } : {}),
          ...(literal === undefined && literalHead(ts, argument) !== undefined ? { head: literalHead(ts, argument) } : {}),
          module: moduleAt(banners, position, file),
          line: source.getLineAndCharacterOfPosition(position).line + 1
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

/**
 * Check a set of files that ship as one artifact. `files` maps a path to its text. Returns problems
 * (empty when every load is a literal under a free name or a reviewed computed site) and the sites.
 */
export function checkRuntimeLoads(files, { artifact, reviewed = REVIEWED_COMPUTED_IMPORTS, ts = loadTypeScript() } = {}) {
  const problems = [];
  const mine = reviewed.filter((entry) => entry.artifact === artifact);
  const hits = new Map(mine.map((entry) => [entry, 0]));
  const sites = [];
  for (const [file, text] of Object.entries(files)) {
    for (const site of runtimeLoadSites(text, file, ts)) {
      sites.push({ file, ...site });
      const where = `${file}:${site.line} (${site.module})`;
      if (site.literal !== undefined) {
        if (site.literal.startsWith(HELD_PREFIX)) problems.push(`${where}: ${site.call}("${site.literal}") loads a third-party-held name at run time`);
        continue;
      }
      if (site.head !== undefined && site.head.startsWith(HELD_PREFIX)) {
        problems.push(`${where}: ${site.call}(${site.argument}) builds a third-party-held name at run time`);
        continue;
      }
      const matchesShape = (entry) => entry.call === site.call && entry.argument === site.argument && (
        entry.file !== undefined
          ? file === entry.file && site.module === entry.module
          : site.module === entry.module || site.module.endsWith(`/${entry.module}`)
      );
      const known = mine.find((entry) => matchesShape(entry) && entry.line !== undefined && site.line === entry.line)
        ?? mine.find((entry) => matchesShape(entry));
      // Count same-shaped calls for duplicate diagnostics, not permission to load at another site.
      // Even one call in the exact file is refused if it moved off its reviewed line.
      if (known) hits.set(known, hits.get(known) + 1);
      if (!known || (known.line !== undefined && site.line !== known.line)) {
        const expected = known?.line !== undefined ? ` The reviewed call site is ${known.file ?? known.module}:${known.line}.` : "";
        problems.push(`${where}: ${site.call}(${site.argument}) loads a computed name; Node would resolve it from the user's tree. Inline it (a literal specifier), or review it into REVIEWED_COMPUTED_IMPORTS${expected}`);
      }
    }
  }
  for (const [entry, count] of hits) {
    if (count !== entry.count) problems.push(`${entry.module}: the reviewed ${entry.call}(${entry.argument}) matched ${count} time(s), not ${entry.count}; re-review it, and never widen an entry`);
  }
  return { problems, sites };
}
