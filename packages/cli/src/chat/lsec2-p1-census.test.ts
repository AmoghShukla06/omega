import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const cli = "packages/cli/src/";
const chat = `${cli}chat/`;
const terminal = `${chat}terminal-io.ts`;
const fixture = `${chat}approval-sanitize-test-support.ts`;
const tui = `${chat}tui/live-controller.ts`;

const rawNames = new Set(["readControlLine", "readConfirmLine", "controlLine"]);
const sourceNames = new Set([
  "lineSource",
  "activeIterator",
  "stampPhysicalSubmission",
  "beginControlLine",
  "cancelPendingRead",
  "injectedTransport",
  "prepareLineCard",
  "slashQuestions",
]);

interface Site {
  readonly signature: string;
  readonly location: string;
}

function scopes(node: ts.Node): readonly string[] {
  const names: string[] = [];
  for (let ancestor = node.parent; ancestor !== undefined; ancestor = ancestor.parent) {
    if (
      (ts.isFunctionDeclaration(ancestor) ||
        ts.isMethodDeclaration(ancestor) ||
        ts.isInterfaceDeclaration(ancestor)) &&
      ancestor.name !== undefined
    ) {
      names.push(ancestor.name.getText());
    }
    if (ts.isConstructorDeclaration(ancestor)) names.push("constructor");
    if (
      ts.isArrowFunction(ancestor) &&
      (ts.isVariableDeclaration(ancestor.parent) || ts.isPropertyAssignment(ancestor.parent))
    ) {
      names.push(ancestor.parent.name.getText());
    }
  }
  return [...names, "module"];
}

function owner(node: ts.Node): string {
  return scopes(node)[0]!;
}

function text(node: ts.Node): string {
  return node.getText().replace(/\s+/g, " ");
}

function access(node: ts.Node): string {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) {
    // Distinguish a read, invocation, argument or return, even with the exact same property access.
    const next = parent.parent;
    if (ts.isCallExpression(next) && next.expression === parent) return text(next);
    const context = ts.isVariableDeclaration(next)
      ? `bind ${next.name.getText()}`
      : ts.isCallExpression(next)
        ? `pass to ${text(next.expression)}`
        : ts.isReturnStatement(next)
          ? "return"
          : ts.SyntaxKind[next.kind];
    return `${context} ${text(parent)}`;
  }
  if (
    ts.isPropertyAssignment(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isPropertySignature(parent) ||
    ts.isFunctionDeclaration(parent)
  ) {
    return `${ts.SyntaxKind[parent.kind]} ${text(node)}`;
  }
  if (ts.isVariableDeclaration(parent) || ts.isParameter(parent))
    return `${ts.SyntaxKind[parent.kind]} ${text(node)}`;
  if (ts.isCallExpression(parent))
    return parent.expression === node
      ? text(parent)
      : `pass ${text(node)} to ${text(parent.expression)}`;
  if (ts.isBindingElement(parent)) return text(parent);
  return `${ts.SyntaxKind[parent.kind]} ${text(parent)}`;
}

/**
 * Track named raw seams as values, not only calls. Also track a whole object that embeds a raw
 * reader: copying or passing that object must not be an escape hatch. Some original IO parameters
 * enter the trusted transport with a raw capability (seeded explicitly below).
 */
function inventory(path: string, source: string): readonly Site[] {
  // Most package sources do not refer to these capabilities. Include escapes so the AST still
  // catches an escaped identifier or string key.
  const names = new Set([...rawNames, ...sourceNames, "onPhysicalSubmission"]);
  if (![...names, "onApproval", "\\u", "\\x"].some((name) => source.includes(name))) return [];
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const references: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) references.push(node);
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const tagged = new Set<string>();
  const local = (node: ts.Node, name: string) => `${owner(node)}:${name}`;
  const isTagged = (node: ts.Node, name: string) =>
    scopes(node).some((scope) => tagged.has(`${scope}:${name}`));
  const enclosesRaw = (node: ts.Node | undefined): boolean => {
    if (node === undefined) return false;
    if (ts.isFunctionLike(node)) return false;
    if (ts.isIdentifier(node)) return rawNames.has(node.text) || isTagged(node, node.text);
    if (ts.isPropertyAccessExpression(node)) return rawNames.has(node.name.text);
    if (ts.isElementAccessExpression(node))
      return (
        ts.isStringLiteralLike(node.argumentExpression) &&
        rawNames.has(node.argumentExpression.text)
      );
    if (ts.isStringLiteralLike(node)) return rawNames.has(node.text);
    if (ts.isCallExpression(node))
      return ts.isIdentifier(node.expression) && node.expression.text === "prepareLineCard";
    return ts.forEachChild(node, (child) => (enclosesRaw(child) ? true : undefined)) === true;
  };
  if (path === terminal) {
    for (const method of [
      "injectedTransport",
      "withControlPrompt",
      "hasControlPromptTransport",
      "createChatInputCoordinator",
    ])
      tagged.add(`${method}:io`);
    tagged.add("withControlPrompt:iterator");
  }
  // A simple local provenance pass catches explicit aliases, whole-IO spreads and shorthand objects.
  // Origins outside these typed source boundaries are rejected by the named inventory itself.
  let changed: boolean;
  do {
    const start = tagged.size;
    for (const ref of references) {
      if (!ts.isIdentifier(ref)) continue;
      if (
        ts.isVariableDeclaration(ref.parent) &&
        ref.parent.name === ref &&
        enclosesRaw(ref.parent.initializer)
      )
        tagged.add(local(ref, ref.text));
      if (ts.isParameter(ref.parent) && ref.parent.name === ref && enclosesRaw(ref.parent.type))
        tagged.add(local(ref, ref.text));
      if (
        ts.isBindingElement(ref.parent) &&
        ref.parent.name === ref &&
        (enclosesRaw(ref.parent.propertyName) || rawNames.has(ref.text))
      ) {
        tagged.add(local(ref, ref.text));
      }
      if (
        ts.isBinaryExpression(ref.parent) &&
        ref.parent.left === ref &&
        ref.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        enclosesRaw(ref.parent.right)
      )
        tagged.add(local(ref, ref.text));
    }
    changed = start !== tagged.size;
  } while (changed);
  return references.flatMap((node) => {
    const name = (node as ts.Identifier | ts.StringLiteralLike).text;
    const publication =
      path === tui && name === "onApproval" && ts.isPropertyAccessExpression(node.parent);
    if (!publication && !names.has(name) && (!ts.isIdentifier(node) || !isTagged(node, name)))
      return [];
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
    let use = publication ? "h.onApproval({ ... })" : access(node);
    if (publication || use === "slashQuestions.ask()") {
      const bridge = publication ? "controlPrompts.run" : "createWithControlPrompt";
      for (let ancestor = node.parent; ancestor !== undefined; ancestor = ancestor.parent) {
        if (ts.isCallExpression(ancestor) && text(ancestor.expression) === bridge) {
          use += ` via ${bridge}`;
          break;
        }
      }
    }
    return [
      { signature: `${path} | ${owner(node)} | ${name} | ${use}`, location: `${path}:${line + 1}` },
    ];
  });
}

function routes(file: string, ...uses: readonly string[]): readonly string[] {
  return uses.map((use) => `${file} | ${use}`);
}

// Each exact path, enclosing declaration and use is counted. Moving a raw adapter outside its
// current bridge, adding a second use of it, or replacing a safe destination fails this inventory.
const permitted: readonly string[] = [
  // Ruling 1: the line-source sites moved from chatCommand to runChatCommand as a pure move (same lineSource, single reader).
  ...routes(
    `${cli}chat-command.ts`,
    "module | lineSource | ImportSpecifier lineSource",
    "runChatCommand | lineSource | lineSource(eventsOutput === undefined ? io : { ...io, isTty: false }, completionSource, { history: restoredInputHistory, multiline: false, onBufferedLine: activeTurnCommands.onBufferedLine, onInterrupt: interruptRunningWork, bufferedLineQueue, deferBufferedLines: true, onPhysicalSubmission: inputCoordinator.stampPhysicalSubmission })",
    "runChatCommand | onPhysicalSubmission | PropertyAssignment onPhysicalSubmission",
    "runChatCommand | stampPhysicalSubmission | PropertyAssignment inputCoordinator.stampPhysicalSubmission",
  ),
  ...routes(
    fixture,
    "prepareLineCard | prepareLineCard | FunctionDeclaration prepareLineCard",
    "prepareLineCard | io | VariableDeclaration io",
    "prepareLineCard | readControlLine | PropertyAssignment readControlLine",
    "prepareLineCard | io | ShorthandPropertyAssignment io",
    "lineCard | prepareLineCard | TypeQuery typeof prepareLineCard",
  ),
  ...routes(
    `${chat}input-source.ts`,
    "lineSource | lineSource | FunctionDeclaration lineSource",
    "ChatLineSourceOptions | onPhysicalSubmission | PropertySignature onPhysicalSubmission",
    "submit | onPhysicalSubmission | options.onPhysicalSubmission?.(result)",
    "interactiveLineSource | beginControlLine | MethodSignature beginControlLine(): () => void;",
    "beginControlLine | beginControlLine | MethodDeclaration beginControlLine",
    "interactiveLineSource | cancelPendingRead | MethodSignature cancelPendingRead(): void;",
    "cancelPendingRead | cancelPendingRead | MethodDeclaration cancelPendingRead",
  ),
  ...routes(
    `${chat}slash-question-channel.ts`,
    "tuiSlashQuestionOf | slashQuestions | PropertySignature slashQuestions",
    "tuiSlashQuestionOf | slashQuestions | ConditionalExpression (controller as { slashQuestions?: unknown }).slashQuestions",
  ),
  ...routes(
    `${chat}startup-remediation-shell.ts`,
    "module | lineSource | ImportSpecifier lineSource",
    "runChatStartupRemediationShell | lineSource | lineSource(io, registry.completionNames(), { multiline: false, bufferedLineQueue: bufferedLines, deferBufferedLines: true, onPhysicalSubmission: inputCoordinator.stampPhysicalSubmission })",
    "runChatStartupRemediationShell | onPhysicalSubmission | PropertyAssignment onPhysicalSubmission",
    "runChatStartupRemediationShell | stampPhysicalSubmission | PropertyAssignment inputCoordinator.stampPhysicalSubmission",
  ),
  ...routes(
    terminal,
    "module | lineSource | ImportSpecifier lineSource",
    "module | injectedTransports | VariableDeclaration injectedTransports",
    'module | readControlLine | LiteralType "readControlLine"',
    "injectedTransport | injectedTransport | FunctionDeclaration injectedTransport",
    "injectedTransport | io | Parameter io",
    "injectedTransport | reader | VariableDeclaration reader",
    "injectedTransport | io | bind reader io.readControlLine",
    "injectedTransport | readControlLine | bind reader io.readControlLine",
    "injectedTransport | reader | BinaryExpression reader === undefined",
    "injectedTransport | injectedTransports | injectedTransports.get(reader)",
    "injectedTransport | reader | pass reader to injectedTransports.get",
    "injectedTransport | reader | reader()",
    "injectedTransport | injectedTransports | injectedTransports.set(reader, transport)",
    "injectedTransport | reader | pass reader to injectedTransports.set",
    "withControlPrompt | io | Parameter io",
    "withControlPrompt | io | io.getControlPromptSignal?.()",
    "withControlPrompt | io | BinaryExpression io.withControlPrompt",
    "withControlPrompt | io | io.withControlPrompt({ ...options, signal }, run)",
    "withControlPrompt | injectedTransport | injectedTransport(io)",
    "withControlPrompt | io | pass io to injectedTransport",
    "withControlPrompt | key | VariableDeclaration key",
    "withControlPrompt | io | BinaryExpression io.readControlLine",
    "withControlPrompt | readControlLine | BinaryExpression io.readControlLine",
    "withControlPrompt | io | BinaryExpression io.stdin",
    // C1/C3 guard: the fallback refuses the process stdin when it is raw (the TUI owns it) or not a TTY (a pipe is not an answer).
    "withControlPrompt | key | BinaryExpression key === process.stdin",
    "withControlPrompt | key | pass key to fallbackSerializers.get",
    "withControlPrompt | key | pass key to fallbackSerializers.set",
    "withControlPrompt | key | pass key to pendingFallbackReads.get",
    "withControlPrompt | iterator | VariableDeclaration iterator",
    "withControlPrompt | lineSource | lineSource(io, undefined, { multiline: false, deferBufferedLines: true, answersOnly: true })",
    "withControlPrompt | io | pass io to lineSource",
    "read | iterator | iterator.next()",
    "read | key | pass key to pendingFallbackReads.set",
    "read | key | pass key to pendingFallbackReads.get",
    "read | key | pass key to pendingFallbackReads.delete",
    "finish | iterator | iterator.return?.()",
    "hasControlPromptTransport | io | Parameter io",
    "hasControlPromptTransport | io | BinaryExpression io.withControlPrompt",
    "hasControlPromptTransport | io | BinaryExpression io.readControlLine",
    "hasControlPromptTransport | readControlLine | BinaryExpression io.readControlLine",
    "module | beginControlLine | MethodSignature beginControlLine?(): () => void;",
    "module | cancelPendingRead | MethodSignature cancelPendingRead?(): void;",
    "ChatInputCoordinator | stampPhysicalSubmission | MethodSignature stampPhysicalSubmission(result: IteratorYieldResult<string>): void;",
    "createChatInputCoordinator | io | Parameter io",
    "createChatInputCoordinator | injectedTransport | injectedTransport(io)",
    "createChatInputCoordinator | io | pass io to injectedTransport",
    "createChatInputCoordinator | readControlLine | readControlLine: _source",
    "createChatInputCoordinator | _source | readControlLine: _source",
    "createChatInputCoordinator | io | VariableDeclaration io",
    "createChatInputCoordinator | activeIterator | VariableDeclaration activeIterator",
    "pump | activeIterator | BinaryExpression activeIterator === undefined",
    "pump | activeIterator | activeIterator.next()",
    "read | activeIterator | BinaryExpression activeIterator === undefined",
    "revoke | activeIterator | activeIterator?.cancelPendingRead?.()",
    "revoke | cancelPendingRead | activeIterator?.cancelPendingRead?.()",
    "read | activeIterator | activeIterator?.beginControlLine?.()",
    "read | beginControlLine | activeIterator?.beginControlLine?.()",
    "withPrompt | io | io.getControlPromptSignal?.()",
    "createChatInputCoordinator | io | bind confirm io.confirm",
    "confirm | io | io.getControlPromptSignal?.()",
    "stampPhysicalSubmission | stampPhysicalSubmission | MethodDeclaration stampPhysicalSubmission",
    "setActiveIterator | activeIterator | BinaryExpression activeIterator = iterator",
    "close | activeIterator | activeIterator?.return?.()",
  ),
  ...routes(
    tui,
    "createLiveTuiController | slashQuestions | VariableDeclaration slashQuestions",
    "cancelQuestion | slashQuestions | slashQuestions.cancel()",
    "createLiveTuiController | slashQuestions | slashQuestions.ask() via createWithControlPrompt",
    "withTuiQuestionSession | slashQuestions | slashQuestions.reset()",
    // Ruling 5: not a reader. reset() rejects open questions with SlashQuestionCancelled (cancel -> skip/deny), never answers.
    "start | slashQuestions | slashQuestions.reset()",
    "confirm | onApproval | h.onApproval({ ... }) via controlPrompts.run",
    "createLiveTuiController | slashQuestions | VariableDeclaration slashQuestions",
    "createLiveTuiController | slashQuestions | PropertyAssignment slashQuestions",
  ),
  // Ruling 3: the launch-time trust card reads an injected control reader when present, else its one TTY question.
  ...routes(
    `${chat}directory-trust-line-card.ts`,
    "lineModeTrustCardAsks | readControlLine | BinaryExpression io.readControlLine",
    "lineModeTrustAnswerReader | readControlLine | VariableDeclaration readControlLine",
    "lineModeTrustAnswerReader | readControlLine | bind readControlLine io.readControlLine",
    "lineModeTrustAnswerReader | readControlLine | BinaryExpression readControlLine !== undefined",
    "lineModeTrustAnswerReader | readControlLine | readControlLine()",
  ),
  // Ruling 4: the /plan confirm step asks io.confirm first, then readConfirmLine on a TTY only (default skipped).
  ...routes(
    `${chat}slash-command-composition.ts`,
    "confirmStep | readControlLine | BinaryExpression input.promptIo.readControlLine",
  ),
  ...routes(
    `${chat}types.ts`,
    "ChatCommandIo | readControlLine | PropertySignature readControlLine",
  ),
];

function unwrapExpression(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    node = node.expression;
  return node;
}

function memberName(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text;
  if (ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression))
    return node.expression.text;
  return undefined;
}

function terminalReaderInventory(path: string, source: string): readonly Site[] {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const nodes: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const createInterfaceNames = new Set(["createInterface"]);
  for (const node of nodes) {
    if (
      ts.isImportSpecifier(node) &&
      node.propertyName?.text === "createInterface" &&
      ts.isImportDeclaration(node.parent.parent.parent) &&
      /^(?:node:)?readline(?:\/promises)?$/.test(
        memberName(node.parent.parent.parent.moduleSpecifier) ?? "",
      )
    ) {
      createInterfaceNames.add(node.name.text);
    }
    if (
      ts.isBindingElement(node) &&
      node.propertyName?.getText() === "createInterface" &&
      ts.isIdentifier(node.name)
    ) {
      createInterfaceNames.add(node.name.text);
    }
  }

  // Recognize a directly declared stdin type and plain local aliases of stdin.
  const aliases = new Set<string>();
  const typedStdin = (type: ts.TypeNode | undefined): boolean => {
    if (type === undefined) return false;
    if (ts.isTypeReferenceNode(type))
      return ts.isIdentifier(type.typeName) && type.typeName.text === "WorkerStdin";
    if (ts.isTypeQueryNode(type)) return text(type.exprName) === "process.stdin";
    return ts.isIntersectionTypeNode(type) && type.types.some(typedStdin);
  };
  const stdinFields = new Set(
    nodes.flatMap((node) =>
      ts.isPropertyDeclaration(node) &&
      typedStdin(node.type) &&
      ts.isClassDeclaration(node.parent) &&
      node.parent.name !== undefined
        ? [`${node.parent.name.text}:${memberName(node.name)}`]
        : [],
    ),
  );
  const isStdin = (node: ts.Expression): boolean => {
    const expr = unwrapExpression(node);
    const name = memberName(expr);
    if (
      name === "stdin" ||
      (ts.isIdentifier(expr) && scopes(expr).some((scope) => aliases.has(`${scope}:${expr.text}`)))
    )
      return true;
    if (ts.isPropertyAccessExpression(expr) && expr.expression.kind === ts.SyntaxKind.ThisKeyword) {
      const cls = ts.findAncestor(expr, ts.isClassDeclaration);
      return cls?.name !== undefined && stdinFields.has(`${cls.name.text}:${name}`);
    }
    return false;
  };
  let previousSize: number;
  do {
    previousSize = aliases.size;
    for (const node of nodes) {
      if (
        (ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
        ts.isIdentifier(node.name) &&
        (typedStdin(node.type) || (node.initializer !== undefined && isStdin(node.initializer)))
      ) {
        aliases.add(`${owner(node)}:${node.name.text}`);
      }
    }
  } while (aliases.size !== previousSize);

  return nodes.flatMap((node) => {
    let kind: string;
    let use: string;
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      const method = memberName(callee);
      if (method === undefined) return [];
      if (createInterfaceNames.has(method) || method === "question") {
        kind = createInterfaceNames.has(method) ? "createInterface" : "question";
      } else if (
        (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
        isStdin(callee.expression)
      ) {
        const event = node.arguments[0];
        if (method === "read") kind = "stdin.read";
        else if (
          ["on", "once", "addListener", "prependListener", "prependOnceListener"].includes(
            method,
          ) &&
          event !== undefined &&
          ts.isStringLiteralLike(event) &&
          ["data", "readable"].includes(event.text)
        )
          kind = `stdin.${event.text}`;
        else return [];
      } else return [];
      use = text(node);
    } else if (
      ts.isForOfStatement(node) &&
      node.awaitModifier !== undefined &&
      isStdin(node.expression)
    ) {
      kind = "stdin.iterate";
      use = text(node.expression);
    } else if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      memberName(node.name) === "allowLineSourceFallback"
    ) {
      kind = "allowLineSourceFallback";
      use = text(node);
    } else if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      memberName(node) === "allowLineSourceFallback"
    ) {
      kind = "allowLineSourceFallback";
      use = ts.isBinaryExpression(node.parent) ? text(node.parent) : text(node);
    } else return [];
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
    return [
      { signature: `${path} | ${owner(node)} | ${kind} | ${use}`, location: `${path}:${line + 1}` },
    ];
  });
}

const workerAnswerReader = `${cli}code-worker-answer-reader.ts`;
const permittedWorkerAnswerReaderRoutes = [
  // The single stream consumer drains physical input and forwards only bytes owned by a live ticket.
  `${workerAnswerReader} | constructor | stdin.data | input.on("data", this.receive)`,
  // Discard a preexisting stream buffer before admitting a new ticket.
  `${workerAnswerReader} | read | stdin.read | this.input.read()`,
  // The editor is armed after rendering and reads only the private pass-through, not physical stdin.
  `${workerAnswerReader} | arm | createInterface | createInterface({ input: keys, output: stdout, terminal: true, historySize: 0 })`,
  // REPL task input uses the raw iterator only when the governed terminal reader is not active.
  `${cli}code-worker-repl-command.ts | codeWorkerReplStreamLines | stdin.iterate | stdin as unknown as AsyncIterable<string | Buffer>`,
];

// The carried tree's task iterator is a known baseline site, distinct from its per-card reader.
const carriedReplTaskReader = `${cli}code-worker-repl-command.ts | codeWorkerRepl | stdin.iterate | io.stdin as unknown as AsyncIterable<string | Buffer>`;

const permittedTerminalReaders = [
  // The interactive chat source stamps each physical submission at the live readline boundary.
  `${chat}input-source.ts | interactiveLineSource | createInterface | createInterface({ input, output: process.stdout, terminal: true, historySize: 1000, completer })`,
  // The batch chat source splits a pipe into unprivileged prompt lines.
  `${chat}input-source.ts | stdinLineSource | stdin.iterate | stdin`,
  // Only explicitly opted-in calls can open the serialized standalone fallback. Acceptable under fi-security
  // conditions C1-C3: C1 no second live reader on an owned stream, C2 typeahead never answers, C3 approvals need a person.
  `${terminal} | withControlPrompt | allowLineSourceFallback | options.allowLineSourceFallback !== true`,
  // The standalone approval fallback requires an injected stream and a request without an origin.
  `${chat}approval-gate.ts | confirmOnLine | allowLineSourceFallback | allowLineSourceFallback: lineRequest.origin === undefined && io.stdin !== undefined`,
  // Standalone slash questions opt in for an injected stream, an injected control reader or a real operator terminal.
  // Ruling 4: an opt-in reading the same lineSource (no new stdin reader), EOF = skip, within C1-C3.
  `${chat}slash-command-composition.ts | confirmStep | allowLineSourceFallback | allowLineSourceFallback: input.promptIo.stdin !== undefined || input.promptIo.readControlLine !== undefined || process.stdin.isTTY === true`,
  // Standalone setup questions opt in for an injected stream or a real operator terminal.
  `${chat}setup-surface.ts | run | allowLineSourceFallback | allowLineSourceFallback: input.io.stdin !== undefined || process.stdin.isTTY === true`,
  // This one-shot standalone CLI question owns stdin outside the chat input loop.
  `${chat}directory-trust-command.ts | ask | createInterface | createInterface({ input: process.stdin, output: process.stdout })`,
  // The standalone trust command reads one response and closes its interface in finally.
  `${chat}directory-trust-command.ts | ask | question | readline.question(question)`,
  // Ruling 3: launch-time trust boundary. One question, only when lineModeTrustCardAsks (not --json, not one-shot, not CI,
  // no injected stdin, stdin and stdout TTY); the interface closes on settle and Ctrl-C/EOF decide nothing.
  // It runs before the chat loop creates its lineSource or Ink reader (asserted below), never alongside.
  `${chat}directory-trust-line-card.ts | lineModeTrustAnswerReader | createInterface | createInterface({ input: process.stdin, output: process.stdout, terminal: true })`,
  `${chat}directory-trust-line-card.ts | lineModeTrustAnswerReader | question | rl.question(question, (answer) => settle(answer))`,
  // The pre-mount OSC probe consumes terminal colour replies, not decisions.
  `${chat}tui/terminal-background.ts | subscribe | stdin.data | stdin.on("data", onData)`,
  // This command reads a finite task body from a pipe, not an approval answer.
  `${cli}code-worker-chat-setup.ts | readStdin | stdin.data | stdin.on("data", (chunk) => { value += String(chunk); })`,
  // This standalone command reads a finite supervisor reply as data, not a live approval answer.
  `${cli}code-worker-command.ts | readStdin | stdin.data | stdin.on("data", (chunk) => { value += String(chunk); })`,
];

function unexpected(sites: readonly Site[], allowlist: readonly string[]): readonly string[] {
  const remaining = [...allowlist];
  const failures: string[] = [];
  for (const site of sites) {
    const index = remaining.indexOf(site.signature);
    if (index !== -1) remaining.splice(index, 1);
    else failures.push(`${site.location} | ${site.signature}`);
  }
  return [
    ...failures,
    ...remaining.map((signature) => `Missing expected source route: ${signature}`),
  ];
}

function sourceFiles(): readonly string[] {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ":(glob)packages/*/src/**/*.ts",
      ":(glob)packages/*/src/**/*.tsx",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter(
      (path) =>
        /^packages\/[^/]+\/src\/.*\.tsx?$/.test(path) && !/\.(?:test|spec)\.tsx?$/.test(path),
    );
  return [...new Set(files)];
}

describe("line and overlay control prompt source census", () => {
  it("permits physical readers only at their individually inventoried source boundaries", () => {
    const files = sourceFiles();
    expect(files).toContain(terminal);
    expect(files).toContain(tui);
    const sites = files.flatMap((path) =>
      inventory(path, readFileSync(resolve(root, path), "utf8")),
    );
    expect(unexpected(sites, permitted)).toEqual([]);
  }, 60_000);

  it("permits raw terminal input and fallback opt-ins only at reviewed sites", () => {
    const files = sourceFiles().filter(
      (path) =>
        path.startsWith(chat) ||
        (path.startsWith(cli) && /^code-worker[^/]*\.ts$/.test(path.slice(cli.length))),
    );
    const sites = files.flatMap((path) =>
      terminalReaderInventory(path, readFileSync(resolve(root, path), "utf8")),
    );
    const permitted = files.includes(workerAnswerReader)
      ? [...permittedTerminalReaders, ...permittedWorkerAnswerReaderRoutes]
      : [...permittedTerminalReaders, carriedReplTaskReader];
    expect(unexpected(sites, permitted)).toEqual([]);
  }, 60_000);

  it("runs the launch-time trust card before the chat loop creates its line source", () => {
    const source = readFileSync(resolve(root, `${cli}chat-command.ts`), "utf8");
    const card = source.indexOf("await runLineModeTrustCard(");
    const reader = source.indexOf("lineSource(eventsOutput === undefined");
    expect(card).toBeGreaterThan(-1);
    expect(reader).toBeGreaterThan(-1);
    expect(source.split("runLineModeTrustCard(")).toHaveLength(2);
    expect(card).toBeLessThan(reader);
    expect(source.indexOf("setActiveIterator(")).toBeGreaterThan(card);
    expect(source.indexOf("lineModeTrustCardAsks(")).toBeLessThan(card);
  });

  it("tracks raw reader syntax and both constant and conditional fallback opt-ins", () => {
    const path = `${chat}fixture.ts`;
    const source = `
      import { createInterface as openReader } from 'node:readline/promises';
      function fixture(flag: boolean) {
        const input = process['stdin'];
        const reader = openReader({ input });
        reader['question']('Fixture?');
        input.on('data', onData);
        input['on']('readable', onReady);
        process.stdin.read();
        return [ { allowLineSourceFallback: true }, { ['allowLineSourceFallback']: flag } ];
      }
    `;
    expect(terminalReaderInventory(path, source).map((site) => site.signature)).toEqual(
      routes(
        path,
        "fixture | createInterface | openReader({ input })",
        "fixture | question | reader['question']('Fixture?')",
        "fixture | stdin.data | input.on('data', onData)",
        "fixture | stdin.readable | input['on']('readable', onReady)",
        "fixture | stdin.read | process.stdin.read()",
        "fixture | allowLineSourceFallback | allowLineSourceFallback: true",
        "fixture | allowLineSourceFallback | ['allowLineSourceFallback']: flag",
      ),
    );
  });

  it("rejects indirect forwarding of a reader or a whole IO containing it, including alongside an approved adapter", () => {
    const path = "packages/fixture/src/indirect.ts";
    const adapter = `function insideSerializer(io: Source) { return admit(() => io.readControlLine()); }`;
    const allowed = inventory(path, adapter).map((site) => site.signature);
    expect(allowed).toHaveLength(1);
    expect(unexpected(inventory(path, adapter), allowed)).toEqual([]);
    for (const fixtureText of [
      `function rogue(io: Source) { return io.readControlLine(); }`,
      `function rogue(io: Source) { const { readControlLine: f } = io; return f?.(); }`,
      `function rogue(io: Source) { return handOff(io.readControlLine); }`,
      `function rogue(io: Source) { return io["readControlLine"]; }`,
      `function rogue(f: Fn) { const options = { readControlLine: f }; return handOff({ ...options }); }`,
      `function rogue(io: { readControlLine: Fn }) { const alias = io; return handOff(alias); }`,
      `function rogue(io: Source) { return handOff(io.controlLine); }`,
      `function rogue() { return handOff(readConfirmLine); }`,
    ]) {
      expect(
        unexpected(inventory(path, `${adapter}\n${fixtureText}`), allowed),
        fixtureText,
      ).not.toHaveLength(0);
    }
    expect(
      unexpected(
        inventory(
          path,
          `function insideSerializer(io: Source) {
      handOff(io.readControlLine);
      return admit(() => io.readControlLine());
    }`,
        ),
        allowed,
      ),
    ).toEqual([expect.stringContaining("pass to handOff io.readControlLine")]);
    const extraEscape = inventory(
      path,
      `function rogue(f: Fn) { const io = { readControlLine: f }; return handOff(io); }`,
    );
    expect(
      unexpected(
        extraEscape,
        extraEscape
          .filter((site) => !site.signature.includes("pass io to handOff"))
          .map((site) => site.signature),
      ),
    ).toEqual([expect.stringContaining("pass io to handOff")]);
  });
});
