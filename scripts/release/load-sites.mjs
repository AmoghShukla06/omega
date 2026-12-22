// Every place the published CLI loads code, and whether it goes through the one resolver.
//
// Three rounds in a row the published CLI ran code from the user's directories, each time on a path no
// proof exercised: a computed `import()` over @omega/* names, a worker thread the guard did not reach, and
// the deploy runtime build, which walked up to any directory holding pnpm-workspace.yaml and ran pnpm
// there. The class is "a load site that decides for itself where code comes from". So the CLI has exactly
// one module that may decide that, packages/studio/src/module-scope.ts (RESOLVER_MODULE in the bundle),
// and this scanner reads the built release and refuses every other site (one module pin, FORGED_CONTEXT_MODULE_DIGEST
// below, plus the reviewed per-site rows of NODE_EXECUTABLE_SITE_ROWS below). A site is:
//   module            a static import or export-from, import(), require() (any esbuild alias), require.resolve(),
//                     createRequire(...)(), createRequire(...).resolve(), import.meta.resolve()
//   fork              child_process.fork()
//   worker            new Worker(...)
//   node-executable   process.execPath or process.argv0: the way to start Node on a script
//   launcher-command  a child_process call (spawn, spawnSync, exec, execSync, execFile, execFileSync) whose
//                     command names Node or a JavaScript package manager or runner (JS_LAUNCHERS) as a string,
//                     or whose command is a wrapper (env, xargs, nohup, ...) with such a name among its arguments
//   shell-command     a child_process call that runs through a shell: exec/execSync (always), any call with a
//                     `shell` option that is not literally false, or a command that names a shell (SHELLS). One
//                     whose literal text (the command or its arguments, template text included) names a JS
//                     launcher is refused like a launcher-command. One whose command is computed runs a command
//                     at run time (a spec's verification commands, a bench workspace's host command), which no
//                     check can read: it is listed in the report by module, so a new one is seen
//   computed-command  a child_process call (not a shell) whose command this check cannot reduce to any string
//                     (an object property, a loop variable, a value from a spec or a config): listed in the report
//                     by module with its argument, so each one is read and a new one is seen
//   vm                node:vm compiling code (runInThisContext, runInNewContext, runInContext, compileFunction,
//                     new Script, new SourceTextModule): its import() goes where the vm is told, not to the guard
//   native-addon      process.dlopen
//   code-from-string  eval(), new Function(), Function(): reported, not refused. Node resolves an import() in such
//                     code against the module that made it (a file of omega's package), so the run-time guard's
//                     outside-package and held-name rules govern it; packages/cli/scripts/bundle-held-names.mjs
//                     proves that at bundle time. A direct eval can reach its chunk's module-scoped require, whose
//                     resolutions the guard governs the same way (their parent is a file of omega's package). The
//                     count is in the report, so a new one is seen.
// Outside the resolver a module site is allowed only when its specifier is a literal that cannot reach the
// user's tree: a Node builtin, or a relative path to a file the package itself ships. The one exception is
// OPTIONAL_PEERS: Playwright, the opt-in browser tools' engine the user installs on purpose, which the
// bundle's guard (packages/cli/scripts/held-name-guard.cjs) also lets resolve outside the package. Every
// other site kind is allowed only inside the resolver, with one module pin plus the reviewed per-site rows, and nothing
// else: the module pin is FORGED_CONTEXT_MODULE_DIGEST below (release review of 2026-10-31); the per-site rows are
// NODE_EXECUTABLE_SITE_ROWS below, each one node-executable site matched by the module its chunk banner names, the
// sha256 of its exact line and a count, and each approved by the sealed fi-security record that table names
// (FISANDBOX-CORE-NODEFIELD-75F16047-LOAD-SITE-ROWS-APPROVAL-FISEC.md, sha256
// 8883712f5e189141a4e9bd05d348385c2489dd42e5bc2e3192172b36d7b82351). A changed line re-opens its row: it no longer
// matches, and it needs a new fi-security record. The pin does not change, and no row is added or changed, without such
// a review and record. Only the pinned module may load node:vm (`vm`): a static import or export-from, import(),
// require() or process.getBuiltinModule(). process.getBuiltinModule is accepted only called directly with a string
// literal; any other use of it (a computed name, .call/.apply, taken as a value) is refused in every module.
//
// THREAT MODEL. This gate is a regression guard against accidental or incidental vm / code-generation use in shipped
// code, including what esbuild, TypeScript or a dependency bump could produce. It is NOT a defence against a malicious
// commit or a malicious dependency: those can already run arbitrary code at import, so deliberately obfuscated evasion
// inside a shipped module is out of scope.
//
// Every file the package ships is classified, or the check fails: JavaScript (read here), a POSIX shell
// script (shell-load-sites.mjs: the node it may start, and nothing else), data or documentation (JSON,
// Markdown, the licence), or the Studio page's browser assets (studio-ui-app/, which run in a browser, where
// no node_modules exists to resolve from). A shipped file of any other kind is code nobody checked.
//
// Code held in a string is not parsed: held-text-lint.mjs's HELD_CODE lint covers strings that write code.

import { createHash } from "node:crypto";
import { isBuiltin } from "node:module";
import path from "node:path";
import { loadTypeScript } from "./rewrite-specifiers.mjs";
import { HELD_PREFIX, runtimeLoadSites } from "./runtime-imports.mjs";
import { NODE_BIN_SHEBANG } from "../lib/package-bins.mjs";
import { shellLoadSites } from "./shell-load-sites.mjs";

/** The resolver as esbuild's module banner names it inside a bundle chunk. */
export const RESOLVER_MODULE = "packages/studio/dist/module-scope.js";
/**
 * The one module pinned whole against "every other site kind only inside the resolver" (the per-site rows of
 * NODE_EXECUTABLE_SITE_ROWS below are the only other exception), and the only module that may load
 * node:vm: @omega/core's forged-tool realm (packages/core/src/forged-context.ts). It compiles and runs model-authored
 * forged bodies by design, in a node:vm context created with code generation from strings and WebAssembly off, into
 * which forged-context.ts places no host object; the code it starts is the forged body itself, not code loaded from a
 * path, so the resolver cannot vouch for it. node:vm is not a security boundary: this records where code starts, not
 * that it is contained. Decided at release review on 2026-10-31.
 *
 * The module is pinned whole. Its text as esbuild inlines it into a bundle chunk (from its banner line to the next
 * banner) must have the digest FORGED_CONTEXT_MODULE_DIGEST after one normalisation, canonicalModuleText: every name
 * the module itself binds (a variable, function, class, parameter, catch variable or import) is replaced by a
 * canonical name assigned in declaration order, resolved through TypeScript's binder, so two different bindings never
 * share a name. That absorbs esbuild's renames (`Script2`, `text2`) and nothing else: an import's imported name, a
 * property name, a free name, every string, template, comment and space stays exactly as written. Any other change to
 * the module's bundled text (a site added, removed or moved, an option, a receiver, the prelude, a vm call under another
 * name, a comment esbuild keeps such as a PURE annotation, a space) fails the gate, whatever the module then holds, as
 * does a copy of the module this check cannot parse. The bundled text can also change without an edit to
 * forged-context.ts, after a build change (TypeScript or esbuild version or options, tree-shaking, chunk layout): that
 * fails too, and needs the same review. A comment or a type removed
 * by esbuild never reaches the bundle and does not change the pin. A bundle without the module uses no exception: a
 * vm site or a node:vm load anywhere else is refused.
 *
 * Re-pinning (only with a new release ruling and an independent review receipt of the new module text): rebuild the
 * bundle (node packages/cli/scripts/bundle.mjs), take the digest the failing gate prints, set it below, record the
 * review receipt's sha256 with the release record, replace scripts/release/load-sites-forged-context.fixture.txt with the
 * module's new segment (moduleSegments(<chunk text>, FORGED_CONTEXT_MODULE)[0] over the bundle chunk that holds it),
 * and update scripts/release/load-sites-forged-context.test.mjs where it counts the module's sites or anchors on its
 * text. Those tests run in `pnpm test:release` (release.yml), not in ci.yml: run them in the re-pin change.
 *
 * Pinned: forged-context.ts at v1.0.0 pre-launch security drill (added 5s FORGED_EXEC_TIMEOUT_MS, host-realm timeout
 * normalization preventing cross-realm Error.prototype.toString escape, null-proto settled map, and prepareStackTrace
 * host-frame filtering; same 8 vm sites, same 1 node:vm load, zero host objects exposed).
 */
export const FORGED_CONTEXT_MODULE = "packages/core/dist/forged-context.js";
export const FORGED_CONTEXT_MODULE_DIGEST = "391b8287b9aeffb8d4d4a4cb1801dfd02e9bfe595f70ab0908f42457bfac8799";
/** node:vm by either name: only FORGED_CONTEXT_MODULE may load it, and only while it matches its pin. */
const VM_MODULES = new Set(["vm", "node:vm"]);

/**
 * The sealed fi-security record that approves every row of NODE_EXECUTABLE_SITE_ROWS: its file name (kept with the
 * release security reviews) and the sha256 of its bytes.
 */
export const NODE_EXECUTABLE_SITE_ROWS_RECORD = Object.freeze({
  file: "FISANDBOX-CORE-LOADSITE-E-ROWS-BE4F1B3B.json",
  sha256: "aeff4e2529f1da883d293d22221ffeedffcbcb37a3a93634bc1af70f126ac213"
});
/**
 * The reviewed per-site rows: node-executable sites (process.execPath, process.argv0) outside the resolver that
 * fi-security approved one by one, in NODE_EXECUTABLE_SITE_ROWS_RECORD (2026-11-24, route E: @omega/core be4f1b3b reads the
 * current Node into one function-local const per site, on its own line, bound to a name no other module binds, so a
 * chunk-level rename cannot change the hashed line; it supersedes the 2026-11-22 rows of
 * FISANDBOX-CORE-NODEFIELD-75F16047-LOAD-SITE-ROWS-APPROVAL-FISEC.md and the never-indexed 993e0268 rows).
 * A site matches a row when the module the guard reports for it (its chunk banner, so
 * a file only named like the module, with no banner, matches nothing), the kind "node-executable" and the sha256 of its
 * line's exact text (the bundle file's line, no trailing newline) all equal the row's; a row allows at most `count`
 * sites, counted across every file of the check. Every other node-executable site outside the resolver is refused, and
 * a row never covers a site of another kind on its line.
 *
 * A changed line re-opens its row: its hash no longer matches, the site is refused, and the new line needs a new sealed
 * fi-security record before a row names it. `source` and `reason` are the record's text, verbatim. The record covers
 * these three sites only; the other node-executable sites the bundle flags are not rows.
 */
export const NODE_EXECUTABLE_SITE_ROWS = Object.freeze([
  Object.freeze({
    module: "packages/core/dist/sandbox-linux-mount-confinement.js",
    kind: "node-executable",
    lineSha256: "26cfefff17796fd4d6ed020d2a054718a709947ab0533b1c684dff03a9bcdec5",
    count: 1,
    source: "sandbox-linux-mount-confinement.ts:741 @ be4f1b3b",
    reason: "current node's path, used only by path.dirname(sandboxMountProbeCurrentNode) for a read-only bind, not an execution."
  }),
  Object.freeze({
    module: "packages/core/dist/sandbox-linux-mount-confinement.js",
    kind: "node-executable",
    lineSha256: "9a439cd8c3419a48a62bc769d136170ca6a23835a9925cd11b6581e079798142",
    count: 1,
    source: "sandbox-linux-mount-confinement.ts:971 @ be4f1b3b",
    reason: "re-exec current node with constant LINUX_MOUNT_SOCKET_PROBE_SOURCE, fixed -e/--, via the fixed setup script."
  }),
  Object.freeze({
    module: "packages/core/dist/sandbox.js",
    kind: "node-executable",
    lineSha256: "0308b675ed6dc54d67c7a0cc51aa08524f1afec3414a65456f88bad38650746f",
    count: 1,
    source: "sandbox.ts:958 @ be4f1b3b",
    reason: "re-exec current node with constant LINUX_EGRESS_BRIDGE_SOURCE, fixed -e/--."
  })
]);

/** Every segment of `module` in one bundle file: the text from its banner line to the next banner or the end. */
export function moduleSegments(text, module) {
  const banners = [...text.matchAll(/^\/\/ ((?:packages|node_modules)\/\S+)$/gm)];
  const segments = [];
  banners.forEach((banner, index) => {
    if (banner[1] !== module) return;
    segments.push(text.slice(banner.index, index + 1 < banners.length ? banners[index + 1].index : text.length));
  });
  return segments;
}

/**
 * A module segment's text with every name the segment binds replaced by `⟨n⟩`, n counting bindings in declaration
 * order. Names are resolved by TypeScript's binder (a one-file program, no lib, no resolution), so a reference takes
 * its own declaration's canonical name and a free name (a global, or a binding outside the segment) is kept as written.
 * An import keeps the name it imports (`Script as ⟨1⟩`), and a shorthand property or binding keeps its key. Throws when the segment does not parse.
 */
export function canonicalModuleText(segment, ts = loadTypeScript()) {
  const fileName = "/omega-pinned-module.js";
  const source = ts.createSourceFile(fileName, segment, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const options = { allowJs: true, noLib: true, noResolve: true, noEmit: true, types: [], target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext };
  const host = {
    getSourceFile: (name) => (name === fileName ? source : undefined),
    fileExists: (name) => name === fileName,
    readFile: () => undefined,
    writeFile: () => {},
    getDefaultLibFileName: () => "/lib.d.ts",
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDirectories: () => [],
    directoryExists: () => true
  };
  const program = ts.createProgram({ rootNames: [fileName], options, host });
  const syntax = program.getSyntacticDiagnostics(source);
  if (syntax.length > 0) throw new Error(`it does not parse: ${ts.flattenDiagnosticMessageText(syntax[0].messageText, " ")}`);
  const checker = program.getTypeChecker();
  const BINDING = ts.SymbolFlags.Variable | ts.SymbolFlags.Function | ts.SymbolFlags.Class | ts.SymbolFlags.Alias;
  const own = (symbol) => symbol !== undefined && (symbol.flags & BINDING) !== 0 && (symbol.declarations ?? []).some((declaration) => declaration.getSourceFile() === source);
  const isKey = (node) => {
    const parent = node.parent;
    return (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === node) ||
      ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isBindingElement(parent)) && parent.propertyName === node) ||
      ((ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node) ||
      ts.isMetaProperty(parent);
  };
  const uses = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && !isKey(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      if (own(symbol)) uses.push({ node, symbol });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const declaredAt = (symbol) => Math.min(...symbol.declarations.filter((declaration) => declaration.getSourceFile() === source).map((declaration) => (declaration.name ?? declaration).getStart(source)));
  const order = [...new Set(uses.map((use) => use.symbol))].sort((a, b) => declaredAt(a) - declaredAt(b));
  const canonical = new Map(order.map((symbol, index) => [symbol, `\u27e8${index + 1}\u27e9`]));
  const edits = uses.map(({ node, symbol }) => {
    const name = canonical.get(symbol);
    const parent = node.parent;
    let text = name;
    if (ts.isShorthandPropertyAssignment(parent) || (ts.isBindingElement(parent) && parent.propertyName === undefined && ts.isObjectBindingPattern(parent.parent))) text = `${node.text}: ${name}`;
    else if (ts.isImportSpecifier(parent) && parent.propertyName === undefined) text = `${node.text} as ${name}`;
    else if (ts.isExportSpecifier(parent) && parent.propertyName === undefined) text = `${name} as ${node.text}`;
    return [node.getStart(source), node.getEnd(), text];
  });
  let text = segment;
  for (const [from, to, replacement] of edits.sort((a, b) => b[0] - a[0])) text = text.slice(0, from) + replacement + text.slice(to);
  return text;
}

/** sha256 of a module segment's canonical text (canonicalModuleText). */
export function moduleDigest(segment, ts = loadTypeScript()) {
  return createHash("sha256").update(canonicalModuleText(segment, ts)).digest("hex");
}

/**
 * Whether one bundle file's copies of the forged-tool module match the pin: `{ present, pinned, found }`, where found
 * lists each copy's digest (or why it could not be read). Not present: the file holds no such module.
 */
export function forgedContextPin(text, ts = loadTypeScript()) {
  const found = moduleSegments(text, FORGED_CONTEXT_MODULE).map((segment) => {
    try {
      return moduleDigest(segment, ts);
    } catch (error) {
      return `unreadable (${error instanceof Error ? error.message : String(error)})`;
    }
  });
  return { present: found.length > 0, pinned: found.length > 0 && found.every((digest) => digest === FORGED_CONTEXT_MODULE_DIGEST), found };
}

/** Bare names a CLI file may load from outside its package; the guard's OPTIONAL_PEERS must be this list. */
export const OPTIONAL_PEERS = Object.freeze(["playwright"]);
/** Commands that run JavaScript: Node itself, and the package managers and runners that run a package's scripts. */
export const JS_LAUNCHERS = Object.freeze(["node", "nodejs", "npm", "npx", "pnpm", "pnpx", "yarn", "yarnpkg", "corepack", "bun", "bunx", "deno", "tsx", "ts-node"]);

/** Shells: a command run through one is a string this check cannot read. */
export const SHELLS = Object.freeze(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish", "csh", "tcsh", "cmd", "powershell", "pwsh"]);
/** Commands that run their arguments as a program: a JS launcher among their arguments is started by them. */
export const WRAPPERS = Object.freeze(["env", "xargs", "nohup", "nice", "timeout", "sudo", "doas", "exec", "time", "stdbuf", "setsid", "chrt", "ionice", "caffeinate"]);

const CHILD_PROCESS = /^(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\d*$/;
const ALWAYS_SHELL = /^(?:exec|execSync)\d*$/;
const FORK = /^fork\d*$/;
const WORKER = /^Worker\d*$/;
const VM_CALLS = /^(?:runInThisContext|runInNewContext|runInContext|compileFunction)\d*$/;
const VM_CLASSES = /^(?:Script|SourceTextModule|SyntheticModule)\d*$/;

function stringValue(ts, node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;
}

/** The literal text of a template with substitutions (its head and the text after each one), joined by spaces. */
function templateText(ts, node) {
  return ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ") : undefined;
}

const FUNCTION_LIKE = (ts, node) => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);

/** True for a reference to getBuiltinModule: `x.getBuiltinModule`, `x["getBuiltinModule"]` or a bare `getBuiltinModule`. */
function isGetBuiltinModule(ts, node) {
  return (ts.isIdentifier(node) && node.text === "getBuiltinModule") ||
    (ts.isPropertyAccessExpression(node) && node.name.text === "getBuiltinModule") ||
    (ts.isElementAccessExpression(node) && stringValue(ts, node.argumentExpression) === "getBuiltinModule");
}

/**
 * A getBuiltinModule reference as a load site, or undefined when `node` is not one: `{ argument, literal? }`. Only a
 * direct call with a string literal (`process.getBuiltinModule("node:fs")`) has a literal. Every other use is computed:
 * a non-literal argument, `.call`/`.apply` (or `["call"]`/`["apply"]`), or the function taken as a value (assigned,
 * destructured, passed). A property name that merely reads "getBuiltinModule" is not a reference.
 */
function getBuiltinModuleSite(ts, node, source) {
  const parent = node.parent;
  if (ts.isIdentifier(node)) {
    if (node.text !== "getBuiltinModule") return undefined;
    if ((ts.isPropertyAccessExpression(parent) && parent.name === node) || ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === node)) return undefined;
  } else if (!isGetBuiltinModule(ts, node)) return undefined;
  if (ts.isCallExpression(parent) && parent.expression === node) {
    const first = parent.arguments[0];
    const literal = first === undefined ? undefined : stringValue(ts, first);
    return { argument: first === undefined ? "" : first.getText(source), ...(literal === undefined ? {} : { literal }) };
  }
  const via = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text
    : ts.isElementAccessExpression(parent) && parent.expression === node ? stringValue(ts, parent.argumentExpression) : undefined;
  if ((via === "call" || via === "apply") && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
    return { argument: `.${via}(${parent.parent.arguments.map((argument) => argument.getText(source)).join(", ")})` };
  }
  return { argument: `${node.getText(source)} taken as a value` };
}

/** The variable declaration an identifier names in an enclosing scope (const, let or var), if any. */
function declarationOf(ts, identifier) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) ? scope.statements : undefined;
    if (!statements) continue;
    for (const statement of statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === identifier.text) return declaration;
      }
    }
  }
  return undefined;
}

/**
 * True when an identifier names a function, variable or parameter this file declares that is not
 * child_process's own (a library's local `exec` helper, an executor passed in): a call to it is not a
 * child_process call. A variable bound from a child_process require stays one.
 */
function boundLocally(ts, identifier) {
  const binds = (name) => ts.isIdentifier(name) ? name.text === identifier.text
    : (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) && name.elements.some((element) => !ts.isOmittedExpression(element) && binds(element.name));
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    if (FUNCTION_LIKE(ts, scope) && scope.parameters.some((parameter) => binds(parameter.name))) return true;
    const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) ? scope.statements : undefined;
    for (const statement of statements ?? []) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === identifier.text) return true;
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find((entry) => binds(entry.name));
      if (declaration !== undefined) return !(declaration.initializer?.getText().includes("child_process") ?? false);
    }
  }
  return false;
}

/** The enclosing function's parameter an identifier names: the function, its name, and the parameter's index. */
function parameterOf(ts, identifier) {
  for (let node = identifier.parent; node; node = node.parent) {
    if (!FUNCTION_LIKE(ts, node)) continue;
    const index = node.parameters.findIndex((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === identifier.text);
    if (index === -1) continue;
    let name = node.name && ts.isIdentifier(node.name) ? node.name.text : undefined;
    if (name === undefined && node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) name = node.parent.name.text;
    return { fn: node, name, index };
  }
  return undefined;
}

/**
 * Every string a command expression can be: literals anywhere in it, followed through the variables it names
 * (their initializers) and, one call deep, through a parameter (its default, and the argument each caller in
 * the same file passes). `spawn(pnpm, ...)` inside `function stage(pnpm, ...)` called as `stage(options.pnpm
 * ?? "pnpm", ...)` is the deploy runtime build that ran pnpm in a planted workspace; it is found as "pnpm".
 */
function commandStrings(ts, node, source, depth = 0, seen = new Set()) {
  const found = [];
  const visit = (child) => {
    const value = stringValue(ts, child) ?? templateText(ts, child);
    if (value !== undefined) found.push(value);
    if (ts.isIdentifier(child) && depth < 3 && !seen.has(child.pos)) {
      seen.add(child.pos);
      const declaration = declarationOf(ts, child);
      if (declaration?.initializer) found.push(...commandStrings(ts, declaration.initializer, source, depth + 1, seen));
      const parameter = declaration === undefined ? parameterOf(ts, child) : undefined;
      if (parameter !== undefined) {
        const own = parameter.fn.parameters[parameter.index];
        if (own.initializer) found.push(...commandStrings(ts, own.initializer, source, depth + 1, seen));
        for (const call of parameter.name === undefined ? [] : callsTo(ts, source).get(parameter.name) ?? []) {
          if (call.arguments[parameter.index]) found.push(...commandStrings(ts, call.arguments[parameter.index], source, depth + 1, seen));
        }
      }
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

const CALL_INDEX = new WeakMap();

/** Every call in a file by the name it calls (an identifier callee), built once per file. */
function callsTo(ts, source) {
  let index = CALL_INDEX.get(source);
  if (index !== undefined) return index;
  index = new Map();
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const list = index.get(node.expression.text) ?? [];
      list.push(node);
      index.set(node.expression.text, list);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  CALL_INDEX.set(source, index);
  return index;
}

/** A command word by its file name, without a Windows extension: `/usr/bin/node` and `npm.cmd` are node and npm. */
function commandBase(word) {
  return (word.split(/[\\/]/).pop() ?? "").replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}

/** The launcher a command string starts (its first word, by file name: `/usr/bin/node`, `npm.cmd`, `pnpm install`). */
function launcherName(value) {
  const base = commandBase(value.trim().split(/\s+/)[0] ?? "");
  return JS_LAUNCHERS.includes(base) ? base : undefined;
}

/** Any word of a string that names a JS launcher (for a wrapper's arguments: `env node x`, `xargs npm i`). */
function launcherWord(value) {
  return value.split(/[\s;&|()'"`=]+/).map(commandBase).find((word) => JS_LAUNCHERS.includes(word));
}

/** The object literal a call's options argument is, followed through a variable, if any. */
function optionsObjects(ts, call) {
  const found = [];
  for (const argument of call.arguments.slice(1)) {
    let node = argument;
    if (ts.isIdentifier(node)) node = declarationOf(ts, node)?.initializer;
    if (node && ts.isObjectLiteralExpression(node)) found.push(node);
  }
  return found;
}

/** True when a child_process call's options ask for a shell (`shell` present and not literally false). */
function asksForShell(ts, call) {
  return optionsObjects(ts, call).some((object) => object.properties.some((property) => {
    if (ts.isShorthandPropertyAssignment(property)) return property.name.text === "shell";
    if (!ts.isPropertyAssignment(property)) return false;
    const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : undefined;
    return name === "shell" && property.initializer.kind !== ts.SyntaxKind.FalseKeyword;
  }));
}

function calleeName(ts, callee) {
  if (ts.isIdentifier(callee)) return { name: callee.text, property: false };
  if (ts.isPropertyAccessExpression(callee)) return { name: callee.name.text, property: true };
  return undefined;
}

/** Banner offsets esbuild writes before each inlined module: `// packages/core/dist/x.js`. */
function moduleAt(text, fallback) {
  const banners = [...text.matchAll(/^\/\/ ((?:packages|node_modules)\/\S+)$/gm)].map((match) => ({ at: match.index, module: match[1] }));
  return (position) => {
    let found = fallback;
    for (const banner of banners) {
      if (banner.at > position) break;
      found = banner.module;
    }
    return found;
  };
}

/** Every load site in one file: `{ kind, call, argument, literal?, module, line }`. */
export function loadSites(text, file, ts = loadTypeScript()) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const at = moduleAt(text, file);
  const sites = runtimeLoadSites(text, file, ts).map((site) => ({ kind: "module", ...site }));
  const add = (node, kind, call, argument, extra = {}) => {
    const position = node.getStart(source);
    sites.push({ kind, call, argument: argument.replace(/\s+/g, " ").trim().slice(0, 160), ...extra, module: at(position), line: source.getLineAndCharacterOfPosition(position).line + 1 });
  };
  const visit = (node) => {
    const builtin = getBuiltinModuleSite(ts, node, source);
    if (builtin !== undefined) add(node, "module", "process.getBuiltinModule", builtin.argument, builtin.literal === undefined ? {} : { literal: builtin.literal });
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && stringValue(ts, node.moduleSpecifier) !== undefined) {
      const literal = stringValue(ts, node.moduleSpecifier);
      add(node, "module", ts.isImportDeclaration(node) ? "static-import" : "static-export", JSON.stringify(literal), { literal });
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && WORKER.test(node.expression.text)) {
      add(node, "worker", "new Worker", node.arguments?.[0]?.getText(source) ?? "");
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
      add(node, "code-from-string", "new Function", node.arguments?.at(-1)?.getText(source) ?? "");
    } else if (ts.isNewExpression(node) && VM_CLASSES.test(calleeName(ts, node.expression)?.name ?? "")) {
      add(node, "vm", `new ${calleeName(ts, node.expression).name}`, node.arguments?.[0]?.getText(source) ?? "");
    } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "process" && ["execPath", "argv0"].includes(node.name.text)) {
      add(node, "node-executable", `process.${node.name.text}`, `process.${node.name.text}`);
    } else if (ts.isCallExpression(node)) {
      const named = calleeName(ts, node.expression);
      const candidate = named !== undefined && !named.property && (FORK.test(named.name) || CHILD_PROCESS.test(named.name));
      const callee = candidate && boundLocally(ts, node.expression) ? undefined : named;
      if (callee !== undefined && FORK.test(callee.name)) {
        add(node, "fork", callee.name, node.arguments[0]?.getText(source) ?? "");
      } else if (callee !== undefined && !callee.property && (callee.name === "eval" || callee.name === "Function")) {
        add(node, "code-from-string", callee.name, node.arguments.at(-1)?.getText(source) ?? "");
      } else if (callee !== undefined && VM_CALLS.test(callee.name)) {
        add(node, "vm", callee.name, node.arguments[0]?.getText(source) ?? "");
      } else if (callee !== undefined && callee.property && callee.name === "dlopen") {
        add(node, "native-addon", "process.dlopen", node.arguments[1]?.getText(source) ?? "");
      } else if (callee !== undefined && CHILD_PROCESS.test(callee.name) && !(callee.property && /^exec\d*$/.test(callee.name)) && node.arguments.length > 0) {
        const command = commandStrings(ts, node.arguments[0], source);
        const base = command.map((value) => commandBase(value.trim().split(/\s+/)[0] ?? ""));
        const argument = node.arguments[0].getText(source);
        const shell = (!callee.property && ALWAYS_SHELL.test(callee.name)) || asksForShell(ts, node) ? "a shell" : base.find((name) => SHELLS.includes(name));
        const runsArguments = shell !== undefined || base.some((name) => WRAPPERS.includes(name));
        const launcher = (shell === undefined ? command.map(launcherName) : command.map(launcherWord)).find((name) => name !== undefined) ??
          (runsArguments && node.arguments[1] !== undefined
            ? commandStrings(ts, node.arguments[1], source).map(launcherWord).find((name) => name !== undefined)
            : undefined);
        if (launcher !== undefined) add(node, "launcher-command", callee.name, argument, { launcher: shell === undefined ? launcher : `${launcher} through ${shell}` });
        else if (shell !== undefined) add(node, "shell-command", callee.name, argument, { shell });
        else if (command.length === 0) add(node, "computed-command", callee.name, argument);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

/** The report a release check prints: site counts by kind, the resolver's sites, the code-from-string sites, the problems. */
export function loadSitesReport({ sites, resolverSites, problems }) {
  const kinds = {};
  for (const site of sites) kinds[site.kind] = (kinds[site.kind] ?? 0) + 1;
  const resolver = sites.filter((site) => site.module === RESOLVER_MODULE).map((site) => `${site.kind} ${site.call}(${site.argument})`);
  const fromString = sites.filter((site) => site.kind === "code-from-string").map((site) => `${site.file}:${site.line} (${site.module}) ${site.call}`);
  const shellScripts = sites.filter((site) => site.kind.startsWith("shell-script")).map((site) => `${site.file}:${site.line} ${site.kind} ${site.call}`);
  const shellCommands = sites.filter((site) => site.kind === "shell-command" && site.module !== RESOLVER_MODULE).map((site) => `${site.file}:${site.line} (${site.module}) ${site.call}(${site.argument})`);
  const computedCommands = sites.filter((site) => site.kind === "computed-command" && site.module !== RESOLVER_MODULE).map((site) => `${site.file}:${site.line} (${site.module}) ${site.call}(${site.argument})`);
  return { sites: sites.length, kinds, resolverSites, resolver, codeFromString: fromString, shellCommands, computedCommands, shellScripts, problems };
}

function bareRoot(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * Check every file of the CLI as it ships. `files` maps a package-relative path to its text; `shipped` is
 * every path the package holds (a relative specifier must name one of them). Returns problems (empty when
 * every site is a builtin, a shipped file, an optional peer, inside the resolver, a pinned forged-tool realm site, or a
 * node-executable site a reviewed row allows) and the sites. `nodeExecutableRows` is the row table, NODE_EXECUTABLE_SITE_ROWS
 * unless a test passes its own.
 */
/** What a shipped file is to this check: "js", "shell", "data" (JSON, Markdown, the licence), "browser", "python-bridge", "node-bridge", or undefined. */
export function shippedFileKind(file) {
  if (file.startsWith("studio-ui-app/")) return "browser";
  if (/^python-bridge\/omega_bridge\/(?:[A-Za-z0-9_]+\/)*[A-Za-z0-9_]+\.py$/.test(file)) return "python-bridge";
  if (/^node_runtime\/(?:(?:runtime|registry|typescript-resolution)\.mjs|adapters\/[a-z0-9-]+\.js)$/.test(file)) return "node-bridge";
  if (/\.[cm]?js$/.test(file)) return "js";
  if (/\.sh$/.test(file)) return "shell";
  if (/\.(?:json|md|txt)$/.test(file) || /^(?:LICENSE|NOTICE|COPYING|THIRD-PARTY-NOTICES)(?:\.[a-z]+)?$/i.test(path.posix.basename(file))) return "data";
  return undefined;
}

export function checkLoadSites(files, { shipped = Object.keys(files), resolver = RESOLVER_MODULE, ts = loadTypeScript(), nodeExecutableRows = NODE_EXECUTABLE_SITE_ROWS, everyRowUsed = false } = {}) {
  const inPackage = new Set(shipped.map((file) => path.posix.normalize(file)));
  const problems = [];
  const sites = [];
  let resolverSites = 0;
  const unpinned = [];
  // Sites each reviewed row has allowed so far, across every file: a row allows at most its count.
  const rowUses = new Map();
  for (const file of [...inPackage].sort()) {
    const kind = shippedFileKind(file);
    if (kind === undefined) problems.push(`${file}: the package ships a file this check cannot classify (not JavaScript, a POSIX shell script, data or the Studio page); it could run code nobody checked`);
    else if ((kind === "js" || kind === "shell") && files[file] === undefined) problems.push(`${file}: the package ships this ${kind === "js" ? "JavaScript" : "shell script"}, but it was not given to the check`);
  }
  for (const [file, text] of Object.entries(files)) {
    if (shippedFileKind(file) === "shell") {
      for (const site of shellLoadSites(text, file, { scanInline: (program, where) => inlineProblems(program, where, ts), launchers: JS_LAUNCHERS, shells: SHELLS })) {
        sites.push({ file, ...site });
        if (site.problem !== undefined) problems.push(`${file}:${site.line} (shell script): ${site.problem}`);
      }
      continue;
    }
    if (text.startsWith("#!")) {
      const eol = text.indexOf("\n");
      const firstLine = eol < 0 ? text : text.slice(0, eol);
      if (firstLine !== NODE_BIN_SHEBANG.trimEnd()) {
        problems.push(`${file}:1 (shebang): shipped JavaScript bin must start with #!/usr/bin/env node (got ${JSON.stringify(firstLine)})`);
      }
    }
    const pin = forgedContextPin(text, ts);
    const fileSites = loadSites(text, file, ts);
    const forgedSites = fileSites.filter((site) => site.module === FORGED_CONTEXT_MODULE && (site.kind === "vm" || (site.kind === "module" && VM_MODULES.has(site.literal))));
    // A copy of the module that does not match its pin fails whatever it holds: with no vm site left it could still
    // start code another way, and the pin is what the exception was granted for.
    if (pin.present && !pin.pinned) unpinned.push({ file, found: pin.found, vm: forgedSites.filter((site) => site.kind === "vm").length, loads: forgedSites.filter((site) => site.kind === "module").length });
    const forgedUnpinned = pin.present && !pin.pinned;
    let lines;
    for (const site of fileSites) {
      sites.push({ file, ...site });
      const where = `${file}:${site.line} (${site.module})`;
      const own = site.module === resolver;
      if (site.kind === "code-from-string" || (["shell-command", "computed-command"].includes(site.kind) && !own)) continue;
      if (site.kind === "module" && site.literal !== undefined) {
        const literal = site.literal;
        if (literal.startsWith(HELD_PREFIX)) problems.push(`${where}: ${site.call}("${literal}") names a third-party-held package`);
        else if (VM_MODULES.has(literal) && site.module === FORGED_CONTEXT_MODULE && forgedUnpinned) continue;
        else if (VM_MODULES.has(literal) && !(site.module === FORGED_CONTEXT_MODULE && pin.pinned)) {
          problems.push(`${where}: ${site.call}("${literal}") loads node:vm, which only ${FORGED_CONTEXT_MODULE} may load, and only while it matches FORGED_CONTEXT_MODULE_DIGEST`);
        } else if (literal.startsWith("node:") || isBuiltin(literal)) continue;
        else if (literal.startsWith("./") || literal.startsWith("../")) {
          const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), literal));
          if (!inPackage.has(target)) problems.push(`${where}: ${site.call}("${literal}") names ${target}, which the package does not ship`);
        } else if (!OPTIONAL_PEERS.includes(bareRoot(literal)) && !own) {
          problems.push(`${where}: ${site.call}("${literal}") resolves a package from wherever omega is installed (the user's tree); inline it, or load it through the resolver`);
        }
        continue;
      }
      if (site.call === "process.getBuiltinModule") {
        problems.push(`${where}: process.getBuiltinModule(${site.argument}) loads a builtin whose name this check cannot read; call it with the builtin's name as a string literal`);
        continue;
      }
      if (own) {
        resolverSites += 1;
        continue;
      }
      // Its vm sites are allowed while the module (found by its banner) matches its pin; an unpinned copy gets the one
      // problem below. A file only NAMED like the module, with no banner, gets no exception.
      if (site.kind === "vm" && site.module === FORGED_CONTEXT_MODULE && pin.present) continue;
      // A node-executable site a reviewed row names by its banner's module and its exact line's sha256, within the
      // row's count (NODE_EXECUTABLE_SITE_ROWS). Any other is refused below, as is every other kind.
      if (site.kind === "node-executable" && moduleSegments(text, site.module).length > 0) {
        lines ??= text.split("\n");
        const lineSha256 = createHash("sha256").update(lines[site.line - 1] ?? "").digest("hex");
        const row = nodeExecutableRows.find((entry) => entry.kind === "node-executable" && entry.module === site.module &&
          entry.lineSha256 === lineSha256 && (rowUses.get(entry) ?? 0) < entry.count);
        if (row !== undefined) {
          rowUses.set(row, (rowUses.get(row) ?? 0) + 1);
          continue;
        }
      }
      const what = site.kind === "module" ? `${site.call}(${site.argument}) loads a computed name` : `${site.call} (${site.kind}${site.launcher ? `: ${site.launcher}` : ""}) starts JavaScript`;
      problems.push(`${where}: ${what} outside ${resolver}; route it through packages/studio/src/module-scope.ts`);
    }
  }
  for (const { file, found, vm, loads } of unpinned) {
    problems.push(`${file}: ${FORGED_CONTEXT_MODULE} (${vm} vm site${vm === 1 ? "" : "s"}, ${loads} node:vm load${loads === 1 ? "" : "s"}) does not match its pin: digest ${found.join(", ")}, pinned ${FORGED_CONTEXT_MODULE_DIGEST}. Its bundled text changed (an edit to packages/core/src/forged-context.ts, or a build change: TypeScript or esbuild version or options, tree-shaking, chunk layout); it is the one module allowed to start code with node:vm, so a change needs a new release ruling, an independent review and a re-pin (see FORGED_CONTEXT_MODULE_DIGEST in scripts/release/load-sites.mjs)`);
  }
  // The release paths (everyRowUsed): a reviewed row whose module this package carries must allow exactly its count. A
  // row that allowed fewer stopped matching its line (a changed line, or a rename under another chunk layout); one that
  // would allow more refuses the extra site above. Named by module and record source only, never by line text.
  if (everyRowUsed) {
    const carried = (module) => Object.entries(files).some(([file, text]) => shippedFileKind(file) !== "shell" && typeof text === "string" && moduleSegments(text, module).length > 0);
    for (const entry of nodeExecutableRows) {
      if (entry.kind !== "node-executable" || !carried(entry.module)) continue;
      const used = rowUses.get(entry) ?? 0;
      if (used !== entry.count) problems.push(`${entry.module}: the reviewed node-executable row (${entry.source}) allowed ${used} of its ${entry.count} site${entry.count === 1 ? "" : "s"}; its bundled line changed or moved, and a new line needs a new sealed fi-security record before a row names it`);
    }
  }
  if (resolverSites === 0) problems.push(`no load site is inside ${resolver}: the resolver is not in this package, or its banner moved; the check cannot attribute sites`);
  return { problems, sites, resolverSites };
}

/** Why an inline program a shipped shell script runs with `node -e` could reach the user's tree: [] when it names only builtins. */
function inlineProblems(program, where, ts) {
  return loadSites(program, where, ts).flatMap((site) => {
    if (site.kind === "module" && site.literal !== undefined && VM_MODULES.has(site.literal)) return [`${site.call}(${site.argument}) in an inline program loads node:vm, which only ${FORGED_CONTEXT_MODULE} may load`];
    if (site.kind === "module" && site.literal !== undefined && (site.literal.startsWith("node:") || isBuiltin(site.literal))) return [];
    return [`${site.call}(${site.argument}) (${site.kind}) in an inline program may name only Node builtins`];
  });
}

/** Read a release CLI tarball (or an unpacked package directory) and check every file it ships. */
export async function checkReleaseTarball(input, { workDir } = {}) {
  const { mkdtemp, readFile, readdir, rm, stat } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  let root = input;
  let scratch;
  if ((await stat(input)).isFile()) {
    scratch = await mkdtemp(path.join(workDir ?? tmpdir(), "omega-load-sites-"));
    execFileSync("tar", ["-xzf", path.resolve(input), "-C", scratch]);
    root = path.join(scratch, "package");
  }
  try {
    const shipped = [];
    const walk = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else shipped.push(path.relative(root, full).split(path.sep).join("/"));
      }
    };
    await walk(root);
    const files = {};
    // The Studio page's assets run in a browser, which has no node_modules to resolve from.
    for (const file of shipped.sort()) if (["js", "shell"].includes(shippedFileKind(file))) files[file] = await readFile(path.join(root, file), "utf8");
    const result = checkLoadSites(files, { shipped, everyRowUsed: true });
    return { files: Object.keys(files).length, ...loadSitesReport(result) };
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const input = process.argv[2];
  if (input === undefined) {
    process.stderr.write("usage: load-sites.mjs <release CLI .tgz or unpacked package dir>\n");
    process.exit(2);
  }
  const report = await checkReleaseTarball(input);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.problems.length === 0 ? 0 : 1);
}
