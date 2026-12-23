import { constants as fsConstants, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, sep, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const CORE_SRC = fileURLToPath(new URL(".", import.meta.url));
const SYNC_HELPER = "harness-os/runtime/persistence.ts";
const ASYNC_HELPER = "harness-os/runtime/jsonl-append-async.ts";
type Site = { file: string; line: number; primitive: string; classification: "shared" | "raw" | "UNRESOLVED" };
type Origin =
  | { kind: "fs" | "promises" | "constants" }
  | { kind: "module"; source: ts.SourceFile }
  | { kind: "method"; name: string; owner: "fs" | "promises" }
  | { kind: "constant"; name: string }
  | { kind: "helper"; async: boolean }
  | { kind: "handle" | "descriptor"; append: Flag }
  | { kind: "handleMethod"; name: string; append: Flag }
  | { kind: "unknown" };
type Flag = "yes" | "no" | "unknown";

// Exact site + review reason, never a filename/directory exemption. No raw appenders or opt-outs are approved.
const REVIEWED_ALLOWLIST: readonly { site: string; reason: string }[] = [
  { site: "thread-memory.ts:198", reason: "FileThreadStore with lockAppends: false writes one conversation turn (several JSONL lines) in a single appendFile, so a crash can tear only the last line; load() truncates a torn tail before the next append. The shared helpers append one value per call and would split a turn across writes." },
  { site: "thread-memory.ts:322", reason: "FileThreadStore writes the appends of one queue turn (several JSONL lines) in a single appendFile under the session lock and truncates back to the prior length if it fails, so they are stored all or none; the shared helpers append one value per call and would split a turn across writes." },
  { site: "agent-mailbox-wal.ts:945", reason: "The file mailbox store writes one compaction's archived deliveries, or one batch of quarantined WAL lines, as several JSONL lines in a single appendFile to its archive or quarantine sidecar (never the WAL, which appends through the shared helper). It runs only inside the store's cross-process file lock, so no other writer of those files runs at the same time, and it uses the shared helpers' tail probe, so a batch starts on a new line when the file does not end in one. The archive append comes before the snapshot rename that drops those deliveries from the store file and the WAL, so a stop in the middle leaves them there and the next compaction archives them again; every archive read skips a line that does not parse and keeps one delivery per id. The shared helpers append one value per call and would turn one compaction into one write per delivery." },
  { site: "workflow-child-checkpoints.ts:279", reason: "The file child store appends one journal line per call inside the store's own file lock, so no other writer of that file runs at the same time. A stop in the middle of an append can tear only the last line: the next append starts on a new line when the file does not end in one, a read skips a line that does not parse, and the next whole write folds the journal in and removes it." },
  { site: "durable-task-journal-store.ts:499", reason: "FileOmegaDurableTaskJournalStore appends one JSONL record per save inside its per-file lock and its in-process queue, so no other writer of that file runs at the same time. Each save first syncs the file under that lock; when the last line is torn or does not parse, the save rewrites the whole file through a temp file and a rename instead of appending. A stop in the middle of an append can therefore tear only the last line: reads skip it, and the next save or prune compacts it away (durable-task-journal-scale.test.ts covers the torn tail)." },
  { site: "workflow-runs.ts:736", reason: "FileWorkflowRunStore appends one checkpoint-log line per call inside the store's own file lock, so no other writer of that file runs at the same time. The encoded entry is written as one JSON string, so a multi-line encrypted envelope stays on one line. A stop in the middle of an append can tear only the last line: the next append starts on a new line when the file does not end in one, a read skips a line that does not parse, and the next whole write folds the log into the store file and removes it (workflow-checkpoint-scale.test.ts covers the torn append)." }
];

function productionSources(directory: string): Map<string, string> {
  const sources = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // testing/** is shipped code. Only fixtures and test/spec files are excluded.
      if (/^(?:__fixtures__|fixtures?)$/.test(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(?:test|spec|fixture)\./.test(entry.name)) {
        if (!entry.isFile()) throw new Error("JSONL census requires regular source files.");
        sources.set(relative(directory, path).split(sep).join("/"), readFileSync(path, "utf8"));
      }
    }
  };
  walk(directory);
  return sources;
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node)
    || (ts.isExpressionWithTypeArguments(node) && isRuntimeHeritage(node))) node = node.expression;
  return node;
}

/**
 * ExpressionWithTypeArguments is RUNTIME code (a class `extends` operand or a value instantiation
 * expression such as `(f)<T>`) everywhere except the erased `implements` clause and interface
 * `extends`. Fail closed: only those two erased positions are skipped.
 */
function isRuntimeHeritage(node: ts.Node): boolean {
  if (!ts.isExpressionWithTypeArguments(node)) return false;
  const clause = node.parent;
  if (ts.isHeritageClause(clause)) {
    if (clause.token === ts.SyntaxKind.ImplementsKeyword) return false;
    if (ts.isInterfaceDeclaration(clause.parent)) return false;
  }
  return true;
}

/** Identifiers in type positions (annotations, `typeof` queries, interface heritage) carry no runtime value. */
function inTypePosition(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (ts.isTypeNode(current) && !isRuntimeHeritage(current)) return true;
    if (ts.isExpression(current) || ts.isStatement(current) || ts.isSourceFile(current)) return false;
  }
  return false;
}

function isFsModule(name: string): boolean {
  return /^(?:node:)?fs(?:\/promises)?$/.test(name);
}

/** One scanner for the real source tree and every inline, multi-file mutation control. */
function scanJsonl(sources: ReadonlyMap<string, string>): Site[] {
  const steps = scanJsonlSteps(sources);
  for (;;) { const step = steps.next(); if (step.done === true) return step.value; }
}
/** The same scan, one source file per step, so a scan of the whole tree can let its worker answer in between. */
function* scanJsonlSteps(sources: ReadonlyMap<string, string>): Generator<void, Site[], void> {
  const files = new Map<string, ts.SourceFile>();
  for (const [name, text] of sources) {
    files.set(`/src/${name}`, ts.createSourceFile(`/src/${name}`, text, ts.ScriptTarget.ES2022, true));
  }
  // No installed typings or external modules are consulted. These declaration-only nodes provide stable
  // symbols for builtins; local imports/re-exports are resolved by the actual TypeScript module graph.
  const fsText = `export declare const appendFile: any, appendFileSync: any, open: any, openSync: any,
    write: any, writeSync: any, writev: any, writevSync: any, close: any, closeSync: any,
    read: any, readSync: any, readv: any, readvSync: any, fstat: any, fstatSync: any,
    fsync: any, fsyncSync: any, fdatasync: any, fdatasyncSync: any, ftruncate: any, ftruncateSync: any,
    createWriteStream: any, writeFile: any, writeFileSync: any, constants: any, promises: any;
    export interface FileHandle { appendFile: any; writeFile: any; write: any; writev: any; }
    declare const fs: any; export default fs;`;
  for (const name of ["/builtin/fs.d.ts", "/builtin/promises.d.ts"]) {
    files.set(name, ts.createSourceFile(name, fsText, ts.ScriptTarget.ES2022, true));
  }
  const resolve = (name: string, from: string): string | undefined => {
    if (isFsModule(name)) return name.endsWith("/promises") ? "/builtin/promises.d.ts" : "/builtin/fs.d.ts";
    if (!name.startsWith(".")) return undefined;
    const path = posix.normalize(posix.join(posix.dirname(from), name));
    const stem = path.replace(/\.[cm]?jsx?$/, "");
    return [path, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.js`, `${stem}/index.ts`]
      .find((candidate) => files.has(candidate));
  };
  const host: ts.CompilerHost = {
    getSourceFile: (name) => files.get(name), getDefaultLibFileName: () => "/no-lib.d.ts",
    writeFile: () => undefined, getCurrentDirectory: () => "/src", getDirectories: () => [],
    fileExists: (name) => files.has(name), readFile: (name) => files.get(name)?.text,
    getCanonicalFileName: (name) => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    resolveModuleNames: (names, from) => names.map((name) => {
      const resolvedFileName = resolve(name, from);
      return resolvedFileName === undefined ? undefined : { resolvedFileName };
    })
  };
  const program = ts.createProgram([...files.keys()], {
    noLib: true, types: [], allowJs: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext
  }, host);
  const checker = program.getTypeChecker();
  const canonicalSymbol = (node: ts.Node): ts.Symbol | undefined => {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
  };
  const assignments = new Map<ts.Symbol, ts.Expression[]>();
  const calls = new Map<ts.Symbol, ts.CallExpression[]>();
  const collect = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      const symbol = canonicalSymbol(node.left);
      if (symbol !== undefined) assignments.set(symbol, [...(assignments.get(symbol) ?? []), node.right]);
    }
    if (ts.isCallExpression(node)) {
      const symbol = canonicalSymbol(node.expression);
      if (symbol !== undefined) calls.set(symbol, [...(calls.get(symbol) ?? []), node]);
    }
    ts.forEachChild(node, collect);
  };
  for (const source of program.getSourceFiles()) if (source.fileName.startsWith("/src/")) { collect(source); yield; }
  const returns = (declaration: ts.FunctionDeclaration): ts.Expression[] => {
    const expressions: ts.Expression[] = [];
    const walk = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression !== undefined) expressions.push(node.expression);
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, walk);
    };
    if (declaration.body !== undefined) walk(declaration.body);
    return expressions;
  };
  const merge = (values: readonly (Origin | undefined)[]): Origin | undefined => {
    const known = values.filter((value): value is Origin => value !== undefined);
    if (known.length === 0) return undefined;
    if (known.length !== values.length) return { kind: "unknown" };
    for (const kind of ["handle", "descriptor"] as const) {
      if (known.every((value) => value.kind === kind)) {
        const modes = known.map((value) => value.kind === "handle" || value.kind === "descriptor" ? value.append : "unknown");
        return { kind, append: modes.includes("yes") ? "yes" : modes.includes("unknown") ? "unknown" : "no" };
      }
    }
    const key = (value: Origin): string => value.kind === "module" ? `module:${value.source.fileName}` : JSON.stringify(value);
    return known.every((value) => key(value) === key(known[0]!)) ? known[0] : { kind: "unknown" };
  };
  const sites: Site[] = [];
  const seenSites = new Set<string>();
  const add = (node: ts.Node, primitive: string, classification: Site["classification"]): void => {
    const source = node.getSourceFile();
    const file = source.fileName.slice("/src/".length);
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const key = `${file}:${node.pos}:${primitive}:${classification}`;
    if (!seenSites.has(key)) { seenSites.add(key); sites.push({ file, line, primitive, classification }); }
  };
  const builtin = (file: string): "fs" | "promises" | undefined =>
    file === "/builtin/fs.d.ts" ? "fs" : file === "/builtin/promises.d.ts" ? "promises" : undefined;
  const member = (base: Origin | undefined, name: string, seen: Set<ts.Symbol>): Origin | undefined => {
    if (base === undefined) return undefined;
    if (base.kind === "fs" || base.kind === "promises") {
      if (name === "promises") return { kind: "promises" };
      if (name === "constants") return { kind: "constants" };
      return { kind: "method", name, owner: base.kind };
    }
    if (base.kind === "constants") return { kind: "constant", name };
    if (base.kind === "handle") return name === "fd"
      ? { kind: "descriptor", append: base.append } : { kind: "handleMethod", name, append: base.append };
    if (base.kind === "module") {
      const symbol = checker.getSymbolAtLocation(base.source);
      return symbol === undefined ? undefined : fromSymbol(checker.getExportsOfModule(symbol).find((s) => s.name === name), seen);
    }
    return { kind: "unknown" };
  };
  // An answer asked for with nothing seen yet depends on the symbol or node alone, and the visit asks for each many times.
  const symbolOrigins = new Map<ts.Symbol, Origin | undefined>();
  const nodeOrigins = new Map<ts.Expression, Origin | undefined>();
  const once = <K>(answers: Map<K, Origin | undefined>, key: K, answer: () => Origin | undefined): Origin | undefined => {
    if (!answers.has(key)) answers.set(key, answer());
    return answers.get(key);
  };
  const fromSymbol = (symbol: ts.Symbol | undefined, seen: Set<ts.Symbol>): Origin | undefined =>
    symbol !== undefined && seen.size === 0 ? once(symbolOrigins, symbol, () => traceSymbol(symbol, seen)) : traceSymbol(symbol, seen);
  const traceSymbol = (symbol: ts.Symbol | undefined, seen: Set<ts.Symbol>): Origin | undefined => {
    if (symbol === undefined || seen.has(symbol)) return undefined;
    const next = new Set(seen); next.add(symbol);
    if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) return fromSymbol(checker.getAliasedSymbol(symbol), next);
    const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (declaration === undefined) return undefined;
    const file = declaration.getSourceFile().fileName;
    const owner = builtin(file);
    if (ts.isSourceFile(declaration)) return owner === undefined ? { kind: "module", source: declaration } : { kind: owner };
    if (owner !== undefined) {
      if (symbol.name === "fs") return { kind: owner };
      if (symbol.name === "constants") return { kind: "constants" };
      if (symbol.name === "promises") return { kind: "promises" };
      if (symbol.name === "FileHandle") return { kind: "handle", append: "unknown" };
      return { kind: "method", owner, name: symbol.name };
    }
    if (ts.isFunctionDeclaration(declaration)) {
      if (file === `/src/${SYNC_HELPER}` && declaration.name?.text === "appendJsonlSync") return { kind: "helper", async: false };
      if (file === `/src/${ASYNC_HELPER}` && declaration.name?.text === "appendJsonl") return { kind: "helper", async: true };
    }
    if (ts.isVariableDeclaration(declaration)) {
      const inputs = [...(declaration.initializer === undefined ? [] : [declaration.initializer]), ...(assignments.get(symbol) ?? [])]
        .filter((input) => !(ts.isIdentifier(input) && input.text === "undefined") && input.kind !== ts.SyntaxKind.NullKeyword);
      if (inputs.length > 0) return merge(inputs.map((input) => origin(input, next)));
    }
    // Callback-style fs.open does not return a descriptor. Its second callback parameter does.
    if (ts.isParameter(declaration) && (ts.isArrowFunction(declaration.parent) || ts.isFunctionExpression(declaration.parent))) {
      const callback = declaration.parent, call = callback.parent;
      if (ts.isCallExpression(call) && call.arguments[call.arguments.length - 1] === callback
        && callback.parameters[1] === declaration) {
        const callee = origin(call.expression, next);
        if (callee?.kind === "method" && callee.owner === "fs" && callee.name === "open") {
          return { kind: "descriptor", append: flags(call.arguments[1], next) };
        }
      }
    }
    if (ts.isParameter(declaration) && declaration.type !== undefined && handleType(declaration.type)
      && ts.isFunctionDeclaration(declaration.parent) && declaration.parent.name !== undefined) {
      const fn = declaration.parent;
      const fnSymbol = canonicalSymbol(fn.name!);
      const index = fn.parameters.indexOf(declaration);
      const uses = fnSymbol === undefined ? [] : calls.get(fnSymbol) ?? [];
      if (uses.length > 0) return merge(uses.map((call) => call.arguments[index] === undefined ? undefined : origin(call.arguments[index]!, next)));
    }
    if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
      const variable = declaration.parent.parent;
      if (ts.isVariableDeclaration(variable) && variable.initializer !== undefined && !declaration.dotDotDotToken) {
        const key = declaration.propertyName ?? declaration.name;
        if (ts.isIdentifier(key) || ts.isStringLiteral(key)) return member(origin(variable.initializer, next), key.text, next);
      }
    }
    if ((ts.isParameter(declaration) || ts.isPropertySignature(declaration)) && declaration.type !== undefined
      && ts.isTypeReferenceNode(declaration.type)) {
      return fromSymbol(checker.getSymbolAtLocation(declaration.type.typeName), next);
    }
    return undefined;
  };
  const flags = (expression: ts.Expression | undefined, seen = new Set<ts.Symbol>()): Flag => {
    if (expression === undefined) return "no";
    const node = unwrap(expression);
    if (ts.isStringLiteralLike(node)) return /^(?:a[sx]?\+?|xa\+?)$/.test(node.text) ? "yes" : "no";
    const value = origin(node, seen);
    if (value?.kind === "constant") return value.name === "O_APPEND" ? "yes" : /^O_/.test(value.name) ? "no" : "unknown";
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarToken) {
      const left = flags(node.left, seen), right = flags(node.right, seen);
      return left === "yes" || right === "yes" ? "yes" : left === "no" && right === "no" ? "no" : "unknown";
    }
    if (ts.isConditionalExpression(node)) {
      const a = flags(node.whenTrue, seen), b = flags(node.whenFalse, seen);
      return a === b ? a : "unknown";
    }
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      const a = flags(node.left, seen), b = flags(node.right, seen);
      return a === b ? a : "unknown";
    }
    if (ts.isCallExpression(node)) {
      const symbol = canonicalSymbol(node.expression);
      const declaration = symbol?.valueDeclaration;
      if (symbol !== undefined && !seen.has(symbol) && declaration !== undefined && ts.isFunctionDeclaration(declaration)) {
        const next = new Set(seen); next.add(symbol);
        const results = returns(declaration).map((value) => flags(value, next));
        return results.length > 0 && results.every((value) => value === results[0]) ? results[0]! : "unknown";
      }
    }
    if (ts.isNumericLiteral(node)) {
      const number = Number(node.text);
      return Number.isSafeInteger(number) && number >= 0 && number <= 0xffffffff
        ? (number & fsConstants.O_APPEND) !== 0 ? "yes" : "no" : "unknown";
    }
    if (ts.isIdentifier(node)) {
      const symbol = canonicalSymbol(node);
      if (symbol !== undefined && !seen.has(symbol)) {
        const declaration = symbol.valueDeclaration;
        if (declaration !== undefined && ts.isVariableDeclaration(declaration)) {
          if (!ts.isVariableDeclarationList(declaration.parent) || (declaration.parent.flags & ts.NodeFlags.Const) === 0) return "unknown";
          const next = new Set(seen); next.add(symbol);
          const inputs = [...(declaration.initializer === undefined ? [] : [declaration.initializer]), ...(assignments.get(symbol) ?? [])];
          const modes = inputs.map((input) => flags(input, next));
          return modes.includes("yes") ? "yes" : modes.length > 0 && modes.every((mode) => mode === "no") ? "no" : "unknown";
        }
      }
    }
    return "unknown";
  };
  const optionFlags = (expression: ts.Expression | undefined, key: "flag" | "flags" = "flag", seen = new Set<ts.Symbol>()): Flag => {
    if (expression === undefined) return "no";
    const node = unwrap(expression);
    if (ts.isStringLiteralLike(node) || node.kind === ts.SyntaxKind.NullKeyword
      || ts.isIdentifier(node) && node.text === "undefined" && canonicalSymbol(node)?.valueDeclaration === undefined) return "no"; // encoding/default argument
    if (ts.isConditionalExpression(node)) {
      const yes = optionFlags(node.whenTrue, key, seen), no = optionFlags(node.whenFalse, key, seen);
      return yes === no ? yes : "unknown";
    }
    if (ts.isIdentifier(node)) {
      const symbol = canonicalSymbol(node);
      const declaration = symbol?.valueDeclaration;
      if (symbol !== undefined && !seen.has(symbol) && declaration !== undefined && ts.isVariableDeclaration(declaration)
        && declaration.initializer !== undefined && ts.isStringLiteralLike(unwrap(declaration.initializer))
        && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0) {
        const next = new Set(seen); next.add(symbol); return optionFlags(declaration.initializer, key, next);
      }
    }
    if (!ts.isObjectLiteralExpression(node)) return "unknown";
    let result: Flag = "no";
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) return "unknown";
      if (!(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) return "unknown";
      if (prop.name.text === "__proto__" || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) return "unknown";
      if (prop.name.text !== key) continue;
      if (!ts.isPropertyAssignment(prop)) return "unknown";
      result = flags(prop.initializer);
    }
    return result;
  };
  const origin = (expression: ts.Expression, seen = new Set<ts.Symbol>()): Origin | undefined => {
    const node = unwrap(expression);
    return seen.size === 0 ? once(nodeOrigins, node, () => traceNode(node, seen)) : traceNode(node, seen);
  };
  const traceNode = (node: ts.Expression, seen: Set<ts.Symbol>): Origin | undefined => {
    if (ts.isIdentifier(node)) {
      // Shorthand names have a property symbol as well as the referenced value symbol.
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      return fromSymbol(symbol, seen);
    }
    if (ts.isPropertyAccessExpression(node)) {
      const base = origin(node.expression, seen);
      return base === undefined ? fromSymbol(checker.getSymbolAtLocation(node.name), seen) : member(base, node.name.text, seen);
    }
    if (ts.isElementAccessExpression(node)) {
      // Even literal computed fs access is deliberately unsupported, rather than silently exempted.
      const base = origin(node.expression, seen);
      return base === undefined ? undefined : { kind: "unknown" };
    }
    if (ts.isCallExpression(node)) {
      const callee = origin(node.expression, seen);
      if (callee?.kind === "method") {
        if (callee.name === "openSync") return { kind: "descriptor", append: flags(node.arguments[1], seen) };
        if (callee.name === "open" && callee.owner === "promises") return { kind: "handle", append: flags(node.arguments[1], seen) };
      }
      const symbol = canonicalSymbol(node.expression);
      const declaration = symbol?.valueDeclaration;
      if (symbol !== undefined && !seen.has(symbol) && declaration !== undefined && ts.isFunctionDeclaration(declaration)
        && declaration.type !== undefined && handleType(declaration.type)) {
        const next = new Set(seen); next.add(symbol);
        return merge(returns(declaration).map((value) => origin(value, next)));
      }
    }
    return undefined;
  };
  const handleType = (node: ts.TypeNode): boolean => {
    if (ts.isTypeReferenceNode(node)) {
      if (fromSymbol(checker.getSymbolAtLocation(node.typeName), new Set())?.kind === "handle") return true;
      return node.typeArguments?.some(handleType) ?? false;
    }
    return ts.isUnionTypeNode(node) && node.types.some(handleType);
  };
  const literalString = (expression: ts.Expression | undefined, seen = new Set<ts.Symbol>()): string | undefined => {
    if (expression === undefined) return undefined;
    const node = unwrap(expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const symbol = canonicalSymbol(node);
      const declaration = symbol?.valueDeclaration;
      if (symbol !== undefined && !seen.has(symbol) && declaration !== undefined && ts.isVariableDeclaration(declaration)
        && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0) {
        const next = new Set(seen); next.add(symbol); return literalString(declaration.initializer, next);
      }
    }
    return undefined;
  };
  // These four exact primitive expressions implement the already reviewed boundary helpers.
  // The synchronous descriptor seam intentionally serves both append and atomic-snapshot paths;
  // tracking arbitrary objects/callbacks through it would weaken the escape rule. Bind these
  // expressions to the COMPLETE reviewed implementation instead. This is not a file exemption:
  // every other reference is still visited, and any implementation edit invalidates the pin and
  // requires review. No raw append site is allowlisted. Pin updates require a source review.
  const implementationPins = new Map<string, { sha256: string; expressions: readonly string[] }>([
    [SYNC_HELPER, { sha256: "0e41c8b739cdde1d44c1b509b0a1177b5a828a6c1efae27e0c8f222db828ceb1", expressions: [
      "openSync(filePath, flags, mode)", "writeSync(fd, data, offset, length)"
    ] }],
    [ASYNC_HELPER, { sha256: "d7ae8feef9e5cdb54dac557deb40cb85a2b50debdf04f3752c2d03e1e557aee1", expressions: [
      "options.handle.writeFile(data)", "appendFile(filePath, data, { mode: options.mode ?? 0o666 })"
    ] }]
  ]);
  const implementationHashes = new Map<string, string>();
  const reviewedPrimitive = (node: ts.CallExpression): boolean => {
    const source = node.getSourceFile(), file = source.fileName.slice("/src/".length);
    const pin = implementationPins.get(file);
    if (pin === undefined || !pin.expressions.includes(node.getText(source))) return false;
    let hash = implementationHashes.get(file);
    if (hash === undefined) {
      hash = createHash("sha256").update(source.text).digest("hex");
      implementationHashes.set(file, hash);
    }
    return hash === pin.sha256;
  };
  const boundarySafe = (call: ts.CallExpression, async: boolean): boolean => {
    if (call.arguments.length < 2 || call.arguments.length > 3 || call.arguments.some(ts.isSpreadElement)) return false;
    const options = call.arguments[2];
    if (options === undefined) return true;
    const node = unwrap(options);
    if (!ts.isObjectLiteralExpression(node)) return false;
    let seen = false;
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) return false;
      if (!(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) return false;
      // An object literal `__proto__` key sets the prototype: inherited options are not reviewed options.
      if (prop.name.text === "__proto__") return false;
      if (prop.name.text !== "separateUnterminatedTail") continue;
      if (seen || async || !ts.isPropertyAssignment(prop) || unwrap(prop.initializer).kind !== ts.SyntaxKind.TrueKeyword) return false;
      seen = true;
    }
    return true;
  };
  const sensitive = (value: Origin | undefined, modules = new Set<ts.SourceFile>()): boolean => {
    if (value === undefined) return false;
    if (value.kind === "module") {
      if (modules.has(value.source)) return false;
      const next = new Set(modules); next.add(value.source);
      const symbol = checker.getSymbolAtLocation(value.source);
      return symbol !== undefined && checker.getExportsOfModule(symbol).some((entry) => sensitive(fromSymbol(entry, new Set()), next));
    }
    return value.kind === "fs" || value.kind === "promises" || value.kind === "helper" || value.kind === "unknown"
      || (value.kind === "handle" || value.kind === "descriptor") && value.append !== "no"
      || value.kind === "handleMethod" && (value.name === "appendFile" || value.append !== "no" && /^(?:write|writev|writeFile|createWriteStream)$/.test(value.name))
      || value.kind === "method" && /^(?:appendFile(?:Sync)?|open(?:Sync)?|write(?:Sync)?|writev(?:Sync)?|writeFile(?:Sync)?|createWriteStream)$/.test(value.name);
  };
  const descriptorMode = (expression: ts.Expression | undefined): Flag => {
    if (expression === undefined) return "unknown";
    const value = origin(expression);
    if (value?.kind === "descriptor" || value?.kind === "handle") return value.append;
    // Standard descriptors are not file appenders. Other opaque numbers are unresolved.
    const node = unwrap(expression);
    return ts.isNumericLiteral(node) && [0, 1, 2].includes(Number(node.text)) ? "no" : "unknown";
  };
  const legalReference = (node: ts.Expression): boolean => {
    let target: ts.Node = node;
    while (ts.isParenthesizedExpression(target.parent) || ts.isAsExpression(target.parent)
      || ts.isNonNullExpression(target.parent) || ts.isSatisfiesExpression(target.parent)
      || ts.isTypeAssertionExpression(target.parent)) target = target.parent;
    const parent = target.parent;
    if (ts.isCallExpression(parent) && parent.expression === target) return true;
    const value = origin(node);
    if (value?.kind === "handle" || value?.kind === "descriptor") {
      if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind)
        && (ts.isIdentifier(parent.right) && parent.right.text === "undefined" || parent.right.kind === ts.SyntaxKind.NullKeyword)) return true;
      if (ts.isCallExpression(parent)) {
        const receiver = origin(parent.expression);
        if (parent.arguments[0] === target && receiver?.kind === "method"
          && /^(?:write(?:Sync)?|writev(?:Sync)?|writeFile(?:Sync)?|appendFile(?:Sync)?|read(?:Sync)?|readv(?:Sync)?|fstat(?:Sync)?|ftruncate(?:Sync)?|fsync(?:Sync)?|fdatasync(?:Sync)?|close(?:Sync)?)$/.test(receiver.name)) return true;
        const declaration = canonicalSymbol(parent.expression)?.valueDeclaration;
        if (declaration !== undefined && ts.isFunctionDeclaration(declaration) && declaration.body !== undefined) {
          const parameter = declaration.parameters[parent.arguments.findIndex((argument) => argument === target)];
          if (parameter?.type !== undefined && handleType(parameter.type)) return true;
        }
      }
    }
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === target) return true;
    if (ts.isVariableDeclaration(parent) && parent.initializer === target) {
      // Mutable aliases may acquire another value later: do not pretend to perform flow analysis.
      const binding = parent.name;
      const supportedBinding = ts.isIdentifier(binding) || ts.isObjectBindingPattern(binding)
        && binding.elements.every((element) => ts.isIdentifier(element.name) && !element.dotDotDotToken
          && element.initializer === undefined && (element.propertyName === undefined
            || ts.isIdentifier(element.propertyName) || ts.isStringLiteral(element.propertyName)));
      return supportedBinding && ts.isVariableDeclarationList(parent.parent) && (parent.parent.flags & ts.NodeFlags.Const) !== 0;
    }
    // Node fs FileHandles are intentionally passed into the reviewed async helper, not an arbitrary callback.
    if ((ts.isShorthandPropertyAssignment(parent) || ts.isPropertyAssignment(parent)) && ts.isObjectLiteralExpression(parent.parent)) {
      const object = parent.parent;
      if (ts.isCallExpression(object.parent) && object.parent.arguments[2] === object) {
        const receiver = origin(object.parent.expression);
        const name = parent.name;
        return value?.kind === "handle" && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === "handle"
          && receiver?.kind === "helper" && receiver.async;
      }
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    // Declarations/exports are resolved by symbols, including import alias -> local export -> rename -> export *.
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        const expr = node.moduleReference.expression;
        if (expr !== undefined && ts.isStringLiteral(expr) && isFsModule(expr.text)) add(node, "require fs", "UNRESOLVED");
      }
      return;
    }
    if (ts.isTypeNode(node) && !isRuntimeHeritage(node)) return;
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require") {
        const name = literalString(node.arguments[0]);
        const resolved = name === undefined ? undefined : resolve(name, node.getSourceFile().fileName);
        const source = resolved === undefined ? undefined : files.get(resolved);
        if (name === undefined || isFsModule(name) || source !== undefined && sensitive({ kind: "module", source })) {
          if (!reviewedDynamicImport(node)) add(node, "dynamic fs import", "UNRESOLVED");
        }
      }
      const callee = origin(node.expression);
      if (callee?.kind === "helper") add(node, callee.async ? "appendJsonl" : "appendJsonlSync", boundarySafe(node, callee.async) ? "shared" : "UNRESOLVED");
      else if (callee?.kind === "method") {
        if (reviewedPrimitive(node)) add(node, callee.name, "shared");
        else if (/^appendFile(?:Sync)?$/.test(callee.name)) add(node, callee.name, "raw");
        else if (callee.name === "createWriteStream" || /^writeFile(?:Sync)?$/.test(callee.name)) {
          const target = node.arguments[0] === undefined ? undefined : origin(node.arguments[0]);
          const options = node.arguments[callee.name === "createWriteStream" ? 1 : 2];
          const callbackOnly = callee.owner === "fs" && callee.name === "writeFile" && options !== undefined
            && (ts.isArrowFunction(unwrap(options)) || ts.isFunctionExpression(unwrap(options)));
          const mode = target?.kind === "descriptor" || target?.kind === "handle" ? target.append
            : callbackOnly ? "no" : optionFlags(options, callee.name === "createWriteStream" ? "flags" : "flag");
          if (mode !== "no") add(node, callee.name, mode === "yes" ? "raw" : "UNRESOLVED");
        } else if (/^(?:write|writeSync|writev|writevSync)$/.test(callee.name)) {
          const mode = descriptorMode(node.arguments[0]);
          if (mode !== "no") add(node, callee.name, mode === "yes" ? "raw" : "UNRESOLVED");
        } else if (callee.name === "open" || callee.name === "openSync") {
          const mode = flags(node.arguments[1]);
          if (mode === "unknown") add(node, "open flags", "UNRESOLVED");
          if (mode === "yes") {
            let result: ts.Node = node;
            while (ts.isAwaitExpression(result.parent) || ts.isParenthesizedExpression(result.parent)
              || ts.isAsExpression(result.parent) || ts.isNonNullExpression(result.parent)) result = result.parent;
            const parent = result.parent;
            const callback = node.arguments[node.arguments.length - 1];
            const tracked = callee.name === "open" && callee.owner === "fs"
              ? callback !== undefined && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
                && callback.parameters[1] !== undefined && ts.isIdentifier(callback.parameters[1].name)
              : ts.isVariableDeclaration(parent) && parent.initializer === result && ts.isIdentifier(parent.name);
            if (!tracked) add(node, "escaped append handle", "UNRESOLVED");
          }
        }
      } else if (callee?.kind === "handleMethod") {
        if (/^(?:appendFile|write|writev|writeFile|createWriteStream)$/.test(callee.name)) {
          const append = callee.name === "appendFile" ? "yes" : callee.append;
          if (append !== "no") add(node, `FileHandle.${callee.name}`, reviewedPrimitive(node) ? "shared" : append === "yes" ? "raw" : "UNRESOLVED");
        } else if (callee.append !== "no" && !/^(?:close|sync|datasync|read|readv|readFile|stat|truncate|chmod|chown|utimes|createReadStream|readLines)$/.test(callee.name)) {
          add(node, "unsupported handle method", "UNRESOLVED");
        }
      } else if (callee?.kind === "unknown") add(node, "alias chain", "UNRESOLVED");
      // A write method on an unresolved FileHandle cannot disappear because the receiver was hidden.
      else if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "appendFile") add(node, "unresolved appendFile receiver", "UNRESOLVED");
    }
    if (ts.isElementAccessExpression(node) && origin(node.expression) !== undefined) add(node, "computed access", "UNRESOLVED");
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      const parent = node.parent;
      const declarationName = (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent)
        || ts.isBindingElement(parent) || ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)
        || ts.isPropertySignature(parent) || ts.isMethodSignature(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node;
      const propertyName = ts.isPropertyAccessExpression(parent) && parent.name === node
        || ts.isBindingElement(parent) && parent.propertyName === node;
      const value = declarationName || propertyName || inTypePosition(node) ? undefined : origin(node);
      if (sensitive(value) && (value?.kind === "unknown" || !legalReference(node))) {
        add(node, "escaped filesystem/helper alias", "UNRESOLVED");
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith("/src/")) continue;
    if (program.getSyntacticDiagnostics(source).length !== 0) add(source, "unparsed source", "UNRESOLVED");
    visit(source);
    yield;
  }
  return sites;
}

function fixture(extra: Record<string, string>): Site[] {
  return scanJsonl(new Map(Object.entries({
    [SYNC_HELPER]: "export function appendJsonlSync(path: string, value: unknown, options?: unknown): void {}",
    ...extra
  })));
}

// Counts are regression sentinels, not discovery limits. Every AST in the source inventory is visited.
const MIGRATED: readonly [string, number][] = [
  ["harness-os/deliverables/index-store.ts", 1], ["model-route-drift-alert-send.ts", 1],
  ["release-alerts.ts", 4], ["capability-packs.ts", 1], ["testing/call-budget.ts", 1]
];

describe("production JSONL append census", () => {
  it("C01 classifies all production appenders, including the shipped testing kit", async () => {
    const steps = scanJsonlSteps(productionSources(CORE_SRC));
    let step = steps.next();
    while (step.done !== true) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      step = steps.next();
    }
    const sites = step.value;
    const exceptions = sites.filter((site) => site.classification === "raw");
    const key = (site: Site): string => `${site.file}:${site.line}`;
    expect(sites.every((site) => site.classification !== "UNRESOLVED"), `filesystem and helper references must resolve without opaque aliases; unresolved sites: ${sites.filter((site) => site.classification === "UNRESOLVED").map((site) => `${site.file}:${site.line} [${String(site.primitive)}]`).join(" ; ")}`).toBe(true);
    expect(new Set(REVIEWED_ALLOWLIST.map((entry) => entry.site)).size === REVIEWED_ALLOWLIST.length
      && REVIEWED_ALLOWLIST.every((entry) => entry.reason.trim().length > 0), "review exceptions have unique sites and explicit reasons").toBe(true);
    expect(exceptions.every((site) => REVIEWED_ALLOWLIST.some((entry) => entry.site === key(site))), `raw append sites require a reviewed exception; unreviewed: ${exceptions.filter((site) => !REVIEWED_ALLOWLIST.some((entry) => entry.site === key(site))).map((site) => `${key(site)} [${String(site.primitive)}]`).join(" ; ")}`).toBe(true);
    expect(REVIEWED_ALLOWLIST.every((entry) => exceptions.some((site) => key(site) === entry.site)), "no stale exception can hide a new site").toBe(true);
    expect(MIGRATED.every(([file, count]) => sites.filter((site) => site.file === file && site.classification === "shared").length === count), "all eight migrated sites route through separating helpers").toBe(true);
    expect(sites.filter((site) => site.primitive === "appendJsonlSync").length >= 12, "the original callers and spend logger remain inventoried").toBe(true);
  }, 120_000); // whole-tree TypeScript scan of every production source (~25 s on E2B); vitest default is 5 s

  it("C02 follows imported aliases through local and renamed exports, export star and namespaces", () => {
    for (const bridge of [
      `import { appendJsonlSync as append } from './harness-os/runtime/persistence.js'; export { append };`,
      `import { appendJsonlSync as local } from './harness-os/runtime/persistence.js'; export { local as append };`,
      `export { appendJsonlSync as append } from './harness-os/runtime/persistence.js';`
    ]) {
      const sites = fixture({ "bridge.ts": bridge, "star.ts": `export * from './bridge.js';`, "use.ts": `
        import { append } from './star.js'; import * as ns from './star.js';
        append('path', {}, { separateUnterminatedTail: false }); ns.append('path', {});` });
      expect(sites.filter((s) => s.primitive === "appendJsonlSync").length === 2, "both calls survive composed export aliases").toBe(true);
      expect(sites.some((s) => s.classification === "UNRESOLVED") && sites.some((s) => s.classification === "shared"), "the opt-out is rejected and the clean namespace call is classified").toBe(true);
    }
  });

  it("C03 discovers default, namespace, named and destructured filesystem append aliases", () => {
    const sites = fixture({ "use.ts": `
      import fs from 'node:fs'; import * as ns from 'fs'; import { appendFile as append } from 'fs/promises';
      import { promises as p } from 'node:fs'; const { appendFileSync: sync } = fs; const twice = append;
      fs.appendFileSync('path', '{}\\n'); ns.appendFile('path', '{}\\n', () => {});
      twice('path', '{}\\n'); p.appendFile('path', '{}\\n'); sync('path', '{}\\n');` });
    expect(sites.filter((s) => s.classification === "raw").length === 5, "all raw filesystem append aliases are detected").toBe(true);
  });

  it("C04 detects FileHandle appends and append streams, but not ordinary writes", () => {
    const sites = fixture({ "use.ts": `
      import { open, writeFile } from 'node:fs/promises'; import { createWriteStream, constants } from 'node:fs';
      const a = await open('path', 'a'); await a.writeFile('{}\\n'); await a.write('{}\\n');
      const b = await open('path', 'r+'); await b.appendFile('{}\\n'); await b.writeFile('{}');
      const c = await open('path', constants.O_WRONLY | constants.O_APPEND); await c.writeFile('{}\\n');
      createWriteStream('path', { flags: 'as+' }); await writeFile('path', '{}');
      const d = await open('path', 'w'); await d.writeFile('{}');` });
    expect(sites.filter((s) => s.classification === "raw").length === 5, "handle flags and append streams are inventoried").toBe(true);
    expect(sites.every((s) => s.classification === "raw"), "non-append writes and resolved references are not false positives").toBe(true);
  });

  it("C05 fails closed on computed access, dynamic imports, escaped callbacks and mutable aliases", () => {
    for (const body of [
      `import * as fs from 'node:fs'; fs[method]('path', '{}\\n');`,
      `const fs = await import('node:fs/promises'); fs.appendFile('path', '{}\\n');`,
      `import { appendFile } from 'fs'; const bound = appendFile.bind(null); bound('path', '{}\\n');`,
      `import { appendFile } from 'fs/promises'; let alias = appendFile; alias('path', '{}\\n');`,
      `import { appendJsonlSync as a } from './harness-os/runtime/persistence.js'; consume(a);`,
      `import { appendJsonlSync as a } from './harness-os/runtime/persistence.js'; a('path', {}, { ...options });`
    ]) expect(fixture({ "use.ts": body }).some((s) => s.classification === "UNRESOLVED"), "opaque filesystem indirection must fail closed").toBe(true);
  });

  it("C06 inventories namespace and default synchronous append descriptors", () => {
    for (const imported of [`import * as fs from 'node:fs';`, `import fs from 'fs';`]) {
      const sites = fixture({ "use.ts": `${imported}
        const fd = fs.openSync('log.jsonl', 'a');
        fs.writeSync(fd, JSON.stringify({ n: 1 }) + '\\n'); fs.closeSync(fd);` });
      expect(sites.some((s) => s.primitive === "writeSync" && s.classification === "raw"), "the namespace descriptor appender is inventoried").toBe(true);
      expect(sites.every((s) => s.classification === "raw"), "resolved append descriptors do not depend on an escape diagnostic").toBe(true);
    }
  });

  it("C07 inventories every FileHandle append writer including vector writes", () => {
    for (const imported of [
      `import { open as acquire } from 'node:fs/promises';`,
      `import * as p from 'fs/promises'; const acquire = p.open;`,
      `import p from 'node:fs/promises'; const acquire = p.open;`,
      `import fs from 'node:fs'; const acquire = fs.promises.open;`,
      `import { promises as p } from 'fs'; const { open: acquire } = p;`
    ]) {
      const sites = fixture({ "use.ts": `${imported}
        const h = await acquire('log.jsonl', 'a'); const alias = h;
        await alias.writev([Buffer.from('{}\\n')]); await alias.write('{}\\n');
        await alias.writeFile('{}\\n'); await alias.appendFile('{}\\n'); await alias.close();` });
      expect(["writev", "write", "writeFile", "appendFile"].every((name) => sites.some((s) => s.primitive === `FileHandle.${name}` && s.classification === "raw")), "all four append-handle writer methods are inventoried by origin").toBe(true);
      expect(sites.every((s) => s.classification === "raw"), "resolved FileHandle aliases do not require an escape diagnostic").toBe(true);
    }
  });

  it("C08 fails closed for object-stored writers and callback-passed primitives", () => {
    for (const body of [
      `import { writeFile } from 'node:fs/promises'; const io = { put: writeFile }; await io.put('log.jsonl', '{}\\n', { flag: 'a' });`,
      `import { writeFile } from 'node:fs/promises'; const io = { writeFile }; await io.writeFile('log.jsonl', '{}\\n', { flag: 'a' });`,
      `import { appendFile } from 'node:fs/promises'; consume(appendFile);`,
      `import { writeFileSync as put } from 'fs'; const io = [put]; io[0]('log.jsonl', '{}\\n', { flag: 'a' });`,
      `import * as fs from 'fs'; const io = { put: fs.writeFile }; io.put('log.jsonl', '{}\\n', { flag: 'a' });`
    ]) {
      expect(fixture({ "use.ts": body }).some((s) => s.classification === "UNRESOLVED"), "escaped append-capable references are rejected even when the eventual call is opaque").toBe(true);
    }
  });

  it("C09 treats unknown flags as unresolved and leaves non-append writes alone", () => {
    for (const body of [
      `import { openSync, writeSync } from 'node:fs'; const fd = openSync('path', chosenFlag); writeSync(fd, '{}\\n');`,
      `import { open } from 'node:fs/promises'; const h = await open('path', chosenFlag); await h.writev([]);`,
      `import { writeFile } from 'node:fs/promises'; await writeFile('path', '{}\\n', { flag: chosenFlag });`,
      `import { writeFileSync } from 'fs'; writeFileSync('path', '{}\\n', options);`,
      `import { writeFileSync } from 'fs'; writeFileSync('path', '{}\\n', { __proto__: { flag: 'a' } });`,
      `import { createWriteStream } from 'node:fs'; createWriteStream('path', { flags: chosenFlag });`
    ]) expect(fixture({ "use.ts": body }).some((s) => s.classification === "UNRESOLVED"), "an undecidable append flag cannot disappear").toBe(true);
    const clean = fixture({ "use.ts": `
      import fs from 'node:fs'; import { writeFile } from 'node:fs/promises';
      await writeFile('path', '{}'); await writeFile('path', '{}', { flag: 'w' });
      fs.writeFileSync('path', '{}', { flag: 'wx' }); fs.writeFile('path', '{}', () => {});
      await writeFile('path', '{}', isText ? 'utf8' : undefined);
      const fd = fs.openSync('path', 'w'); fs.writevSync(fd, []); fs.closeSync(fd);` });
    expect(clean.length === 0, "ordinary non-append writes are not flagged").toBe(true);
  });

  it("C10 follows descriptor primitives through aliases, re-exports and fs.open callbacks", () => {
    const sites = fixture({
      "bridge.ts": `import { openSync as acquire, writeSync as put, writevSync as putv, write as asyncPut, writev as asyncPutv } from 'node:fs'; export { acquire, put, putv, asyncPut, asyncPutv };`,
      "star.ts": `export * from './bridge.js';`,
      "use.ts": `import { acquire as openLog, put as append } from './star.js'; import * as io from './star.js';
        import { open as callbackOpen, write as callbackWrite, writev as callbackWritev } from 'fs';
        const fd = openLog('path', 'ax+'); const alias = fd;
        append(alias, '{}\\n'); io.putv(alias, []); io.asyncPut(alias, '{}\\n', () => {}); io.asyncPutv(alias, [], () => {});
        callbackOpen('path', 'as+', (error, opened) => { callbackWrite(opened, '{}\\n', () => {}); callbackWritev(opened, [], () => {}); });`
    });
    expect(sites.filter((s) => s.classification === "raw").length === 6, "all synchronous and callback descriptor writes survive composed aliases").toBe(true);
    expect(sites.every((s) => s.classification === "raw"), "resolved descriptor and callback references are fully tracked").toBe(true);
    const handles = fixture({
      "bridge.ts": `import { open as acquire } from 'fs/promises'; export { acquire as renamed };`,
      "star.ts": `export * from './bridge.js';`,
      "use.ts": `import * as io from './star.js'; const h = await io.renamed('path', 'ax'); await h.writev([]);`
    });
    expect(handles.some((s) => s.primitive === "FileHandle.writev" && s.classification === "raw"), "append-handle vector writes survive re-exports too").toBe(true);
  });

  it("C11 recognizes append flags and every writeFile and stream form", () => {
    for (const flag of ["'a'", "'a+'", "'as'", "'as+'", "'ax'", "'ax+'", "fs.constants.O_APPEND | fs.constants.O_WRONLY", String(fsConstants.O_APPEND | fsConstants.O_WRONLY)]) {
      const sites = fixture({ "use.ts": `import fs from 'fs'; import { writeFile as promisePut } from 'fs/promises';
        const fd = fs.openSync('path', ${flag}); fs.writeSync(fd, '{}\\n'); fs.closeSync(fd);
        fs.writeFile('path', '{}\\n', { flag: ${flag} }, () => {}); fs.writeFileSync('path', '{}\\n', { flag: ${flag} });
        await promisePut('path', '{}\\n', { flag: ${flag} }); await fs.promises.writeFile('path', '{}\\n', { flag: ${flag} });
        fs.createWriteStream('path', { flags: ${flag} });` });
      expect(sites.filter((s) => s.classification === "raw").length === 6 && sites.every((s) => s.classification === "raw"), "all append-capable flags and writer forms are inventoried").toBe(true);
    }
  });

  it("C14 does not confuse writeFile flag with stream flags", () => {
    const sites = fixture({ "use.ts": `import fs from 'node:fs';
      fs.writeFileSync('path', '{}\\n', { flag: 'a', flags: 'w' });
      fs.createWriteStream('path', { flags: 'a', flag: 'w' });` });
    expect(sites.filter((s) => s.classification === "raw").length === 2, "an unrelated options key cannot mask the effective append flag").toBe(true);
  });

  it("C12 refuses every untracked primitive reference regardless of spelling", () => {
    for (const primitive of ["appendFile", "appendFileSync", "open", "openSync", "write", "writeSync", "writev", "writevSync", "writeFile", "writeFileSync", "createWriteStream"]) {
      for (const use of [
        "const box = { put: primitive };", "const box = { primitive };", "const box = [primitive];",
        "consume(primitive);", "let rebound = primitive;", "const bound = primitive.bind(null);", "const binder = primitive.bind;",
        "primitive[key]('path', '{}');"
      ]) {
        const sites = fixture({ "use.ts": `import { ${primitive} as primitive } from 'node:fs'; ${use}` });
        expect(sites.some((s) => s.classification === "UNRESOLVED"), "unsupported indirection always rejects an append-capable primitive reference").toBe(true);
      }
    }
    for (const body of [
      `import fs from 'fs'; const { [key]: put } = fs; put('path', '{}');`,
      `import fs from 'fs'; const { promises: { writeFile: put } } = fs; put('path', '{}');`,
      `import { open } from 'fs/promises'; const h = await open('path', 'a'); consume(h.writev);`,
      `import { openSync } from 'fs'; const fd = openSync('path', 'a'); const stored = [fd];`,
      `import { open } from 'fs/promises'; const pending = open('path', 'a'); pending.then((h) => h.writev([]));`,
      `import { open as acquire } from 'fs'; acquire('path', 'a', opaqueCallback);`
    ]) expect(fixture({ "use.ts": body }).some((s) => s.classification === "UNRESOLVED"), "unsupported descriptor or namespace plumbing fails closed").toBe(true);
    for (const use of [
      `const io = await import('./bridge.js'); io.put('path', '{}', { flag: 'a' });`,
      `import * as io from './bridge.js'; const hidden = { io };`
    ]) {
      expect(fixture({ "bridge.ts": `export { writeFile as put } from 'node:fs/promises';`, "use.ts": use }).some((s) => s.classification === "UNRESOLVED"), "local module indirection cannot hide filesystem exports").toBe(true);
    }
  });

  it("C15 ignores type-only references but still flags value escapes", () => {
    const typed = fixture({ "typed.ts": `import { appendFile, type FileHandle } from 'node:fs/promises';
export interface Options { readonly handle?: FileHandle; readonly probe?: typeof appendFile }` });
    expect(typed.every((s) => s.classification !== "UNRESOLVED"), "a type annotation or typeof query is not a runtime escape").toBe(true);
    const escaped = fixture({ "escaped.ts": `import { appendFile } from 'node:fs/promises';
export const io: { put: typeof appendFile } = { put: appendFile };` });
    expect(escaped.some((s) => s.classification === "UNRESOLVED"), "a value stored in an object still fails closed").toBe(true);
  });

  it("C16 fails closed on inherited helper options and runtime class heritage", () => {
    const helper = "import { appendJsonlSync } from './harness-os/runtime/persistence.js';";
    for (const call of [
      `appendJsonlSync('log.jsonl', { accepted: true }, { durable: false, __proto__: { separateUnterminatedTail: false } } as { durable: boolean });`,
      `appendJsonlSync('log.jsonl', { accepted: true }, { "__proto__": { separateUnterminatedTail: false } } satisfies object);`
    ]) {
      const sites = fixture({ "inherit.ts": `${helper}\n${call}` });
      expect(sites.some((s) => s.classification !== "shared"), "a prototype-setting option object is not a reviewed helper call").toBe(true);
    }
    const heritage = fixture({ "heritage.ts": `import { appendFileSync } from 'node:fs';\nexport class Recorded extends (appendFileSync('log.jsonl', '{}\\n'), Object) {}` });
    expect(heritage.some((s) => s.classification === "raw" || s.classification === "UNRESOLVED"), "a class extends expression is runtime code").toBe(true);
    const members = fixture({ "members.ts": `import { type FileHandle } from 'node:fs/promises';\nexport interface Options { readonly handle?: FileHandle; open?(): FileHandle }\nexport class Holder { handle?: FileHandle; }` });
    expect(members.every((s) => s.classification !== "UNRESOLVED"), "erased member names are not runtime escapes").toBe(true);
    const initializer = fixture({ "init.ts": `import { appendFile } from 'node:fs/promises';\nexport class Holder { put = appendFile; }` });
    expect(initializer.some((s) => s.classification === "UNRESOLVED"), "a class field initializer holding a primitive still fails closed").toBe(true);
  });

  it("C17 visits value instantiation expressions and keeps erased heritage erased", () => {
    const sideEffect = fixture({ "inst.ts": `import { appendFileSync } from 'node:fs';\nfunction identity<T>(value: T): T { return value; }\nexport const keep = (appendFileSync('log.jsonl', '{}\\n'), identity)<string>;` });
    expect(sideEffect.some((s) => s.classification === "raw" || s.classification === "UNRESOLVED"), "an instantiation expression operand is runtime code").toBe(true);
    const alias = fixture({ "alias.ts": `import { appendFileSync } from 'node:fs';\nconst put = (appendFileSync as <T extends string>(path: string, data: T) => void)<string>;\nput('log.jsonl', '{}\\n');` });
    expect(alias.some((s) => s.classification === "raw" || s.classification === "UNRESOLVED"), "an instantiated primitive alias is tracked").toBe(true);
    const erased = fixture({ "erased.ts": `import { type FileHandle } from 'node:fs/promises';\ninterface Base<T> { h?: T }\nexport interface Options extends Base<FileHandle> {}\ninterface Shape<T> { v?: T }\nexport class Impl implements Shape<FileHandle> {}` });
    expect(erased.every((s) => s.classification !== "UNRESOLVED"), "interface extends and class implements stay erased").toBe(true);
  });

  it("C13 binds implementation primitive recognition to reviewed content, not filenames", () => {
    for (const file of [SYNC_HELPER, ASYNC_HELPER]) {
      const source = readFileSync(join(CORE_SRC, file), "utf8");
      const sites = scanJsonl(new Map([[file, source]]));
      expect(sites.filter((s) => s.classification === "shared").length === 2 && sites.every((s) => s.classification === "shared"), "the exact reviewed implementation has two enclosed primitive sites").toBe(true);
      const changed = scanJsonl(new Map([[file, `${source}\n// Unreviewed implementation revision.\n`]]));
      expect(changed.some((s) => s.classification === "raw" || s.classification === "UNRESOLVED"), "a changed implementation needs renewed review even at the same path").toBe(true);
      const spoofed = fixture({ [file]: `import { appendFileSync } from 'fs'; export function appendJsonlSync(path, value) { appendFileSync(path, value); }` });
      expect(spoofed.some((s) => s.primitive === "appendFileSync" && s.classification === "raw"), "a helper filename or function name alone never exempts a primitive").toBe(true);
    }
  });
});

// r4g (lead-authored, disclosed): ONE reviewed, content-bound dynamic-import exception. The frozen K1/K2 conformance
// fake loads a separate module instance of credential-custody-refusal.js through a query-qualified URL, which no static
// rule can prove safe in general (runtime URL/import.meta replacement). The exception binds the exact site AND the
// sha256 of the whole fake file, so any change to that file makes the import UNRESOLVED again (re-review required);
// literal dynamic imports keep the ordinary checks. The target module is itself checked below (C18).
const REVIEWED_DYNAMIC_IMPORTS: readonly { site: string; fileSha256: string; target: string; reason: string }[] = [{
  site: "testing/credential-custody-fake.ts:1313",
  fileSha256: "5080297a65461d64294a3526912f811ff03c78aa469121371b22df095dfd983a",
  target: "credential-custody-refusal.ts",
  reason: "FREEZE-K1K2-r2 frozen fake (blob 86bea3a2): import(new URL('../credential-custody-refusal.js', ownField(import.meta, 'url')!).href) with only a query parameter set, to evaluate a separate refusal-module instance; the target has no filesystem access."
}];

function reviewedDynamicImport(node: ts.Node): boolean {
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return false;
  const argument = node.arguments[0];
  if (argument === undefined || ts.isStringLiteralLike(argument)) return false;
  const source = node.getSourceFile();
  const site = `${source.fileName.slice("/src/".length)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  const entry = REVIEWED_DYNAMIC_IMPORTS.find((candidate) => candidate.site === site);
  return entry !== undefined && createHash("sha256").update(source.text).digest("hex") === entry.fileSha256;
}

describe("production JSONL append census (r4g reviewed dynamic import)", () => {
  it("C18 keeps the reviewed dynamic import exact-site, content-bound and target-checked", () => {
    const sources = productionSources(CORE_SRC);
    for (const entry of REVIEWED_DYNAMIC_IMPORTS) {
      const file = entry.site.slice(0, entry.site.lastIndexOf(":"));
      const text = sources.get(file);
      if (text === undefined) continue; // dormant where the reviewed file is not part of this tree
      expect(createHash("sha256").update(text).digest("hex") === entry.fileSha256, "a reviewed dynamic import is re-reviewed when its file changes").toBe(true);
      const target = sources.get(entry.target);
      expect(target !== undefined, "the reviewed target module is in the inventory").toBe(true);
      expect(!/\bfrom\s+["'](?:node:)?fs(?:\/promises)?["']|\bimport\(\s*["'](?:node:)?fs/.test(target ?? "fs"), "the reviewed target module imports no filesystem module").toBe(true);
      expect(scanJsonl(new Map([[entry.target, target ?? ""]])).length === 0, "the reviewed target module has no append or unresolved site").toBe(true);
    }
    const body = "export async function f(u: URL) { return await import(u.href); }";
    expect(fixture({ "use.ts": body }).some((s) => s.classification === "UNRESOLVED"), "the same shape at an unreviewed site stays fail-closed").toBe(true);
    const padded = `${"\n".repeat(1312)}export async function f(u: URL) { return await import(u.href); }`;
    expect(fixture({ "testing/credential-custody-fake.ts": padded }).some((s) => s.classification === "UNRESOLVED"), "the reviewed site with different file content stays fail-closed").toBe(true);
    expect(fixture({ "testing/credential-custody-fake.ts": `${"\n".repeat(1312)}export async function f() { return await import('node:fs/promises'); }` })
      .some((s) => s.classification === "UNRESOLVED"), "a literal filesystem import at the reviewed site keeps the ordinary check").toBe(true);
  }, 120_000);
});
