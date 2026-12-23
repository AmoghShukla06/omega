/**
 * Routes of `omega web` read from the source of packages/cli/src/web-command.ts with the TypeScript
 * compiler API. The server is an if-chain inside `createServer((req, res) => { ... })`:
 *
 *   if (req.method === "POST" && url.pathname === "/api/chat") { ...; void handleChat(body, ...); return; }
 *
 * For every branch this records the method and path, the handler function it calls (found in the same
 * file), the JSDoc summary of that handler, the status codes its `res.writeHead(<n>, ...)` calls use,
 * the JSON keys of its `res.end(JSON.stringify({...}))` bodies, and the request-body fields declared by
 * the `JSON.parse(body) as { ... }` assertion. A handler that calls `answerFailure(res, ...)` also has the statuses
 * named in {@link FAILURE_SOURCES}, each with an `error`. Nothing is guessed: a branch it cannot read is reported.
 */
import { cmp } from "../cli/shard-io.mjs";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";

const SOURCE = "packages/cli/src/web-command.ts";

/** Where the statuses `answerFailure` answers with are named, as `status: <n>`. */
const FAILURE_SOURCES = ["packages/cli/src/web-turn-failure.ts", "packages/cli/src/web-turns.ts"];
/** Logged for a caller that already left; no response carries it. */
const NEVER_SENT = "499";

function failureStatuses(repoRoot) {
  const found = FAILURE_SOURCES.map((file) => `${repoRoot}/${file}`)
    .filter((file) => existsSync(file))
    .flatMap((file) => [...readFileSync(file, "utf8").matchAll(/\bstatus: (\d{3})\b/g)].map((match) => match[1]));
  return [...new Set(found)].filter((status) => status !== NEVER_SENT);
}

const text = (node, source) => node.getText(source);

/** `req.method === "GET"` / `url.pathname === "/x"` comparisons inside one condition, joined by &&. */
function conditionParts(expr, source) {
  const out = { method: undefined, path: undefined };
  const visit = (node) => {
    if (!ts.isBinaryExpression(node)) return;
    if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      visit(node.left);
      visit(node.right);
    } else if (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && ts.isStringLiteral(node.right)) {
      const left = text(node.left, source);
      if (left === "req.method") out.method = node.right.text;
      if (left === "url.pathname") out.path = node.right.text;
    }
  };
  visit(expr);
  return out;
}

function jsdocSummary(node) {
  const docs = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc);
  const raw = docs.map((c) => (typeof c.comment === "string" ? c.comment : (c.comment ?? []).map((p) => p.text ?? "").join(""))).join("\n").trim();
  return raw.replace(/\s+/g, " ").replace(/^(?:GET|POST|PUT|DELETE|PATCH)\s+\/\S*\s+[—-]\s+/, "");
}

const keyName = (prop) => (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : undefined);

/** Collect writeHead statuses and the top-level JSON keys of the bodies written after each. */
function responsesIn(root, source, failures) {
  const statuses = new Map();
  let current;
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = text(node.expression, source);
      if (callee === "answerFailure") {
        for (const status of failures) {
          if (!statuses.has(status)) statuses.set(status, { contentType: "application/json", keys: new Map() });
          statuses.get(status).keys.set("error", false);
        }
      }
      if (callee === "res.writeHead" && node.arguments[0] && ts.isNumericLiteral(node.arguments[0])) {
        current = node.arguments[0].text;
        let contentType;
        const headers = node.arguments[1];
        if (headers && ts.isObjectLiteralExpression(headers)) {
          for (const prop of headers.properties) {
            if (ts.isPropertyAssignment(prop) && /^["']?content-type["']?$/i.test(prop.name.getText(source)) && ts.isStringLiteralLike(prop.initializer)) {
              contentType = prop.initializer.text.split(";")[0];
            }
          }
        }
        if (!statuses.has(current)) statuses.set(current, { contentType, keys: new Map() });
      }
      if ((callee === "res.end" || callee === "res.write") && current) {
        const arg = node.arguments[0];
        const json = arg && ts.isCallExpression(arg) && text(arg.expression, source) === "JSON.stringify" ? arg.arguments[0] : undefined;
        if (json && ts.isObjectLiteralExpression(json)) {
          const entry = statuses.get(current);
          for (const prop of json.properties) {
            if (ts.isSpreadAssignment(prop)) {
              const inner = ts.isParenthesizedExpression(prop.expression) ? prop.expression.expression : prop.expression;
              if (ts.isConditionalExpression(inner) && ts.isObjectLiteralExpression(inner.whenTrue)) {
                for (const p of inner.whenTrue.properties) if (keyName(p) && !entry.keys.has(keyName(p))) entry.keys.set(keyName(p), true);
              }
            } else if (keyName(prop)) {
              entry.keys.set(keyName(prop), false);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return [...statuses.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([status, info]) => ({
      status,
      contentType: info.contentType,
      keys: [...info.keys.entries()].map(([name, optional]) => ({ name, optional })).sort((a, b) => cmp(a.name, b.name))
    }));
}

/** Fields of the first `JSON.parse(...) as { a?: T; b?: U }` assertion under `root`. */
function requestBodyFields(root, source) {
  let fields;
  const visit = (node) => {
    if (!fields && ts.isAsExpression(node) && ts.isTypeLiteralNode(node.type) && /JSON\.parse/.test(text(node.expression, source))) {
      fields = node.type.members
        .filter(ts.isPropertySignature)
        .map((m) => ({ name: m.name.getText(source), optional: Boolean(m.questionToken), type: m.type ? text(m.type, source) : "unknown" }));
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return fields;
}

/** The first function declared in this file, called under `block`, that has a JSDoc (for inline branches such as `GET /`). */
function documentedCallee(block, handlers) {
  let found;
  const visit = (node) => {
    if (!found && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const declaration = handlers.get(node.expression.text);
      if (declaration && jsdocSummary(declaration)) found = declaration;
    }
    ts.forEachChild(node, visit);
  };
  visit(block);
  return found;
}

function handlerName(block) {
  let name;
  const visit = (node) => {
    if (!name && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^handle[A-Z]/.test(node.expression.text)) name = node.expression.text;
    ts.forEachChild(node, visit);
  };
  visit(block);
  return name;
}

function leadingComment(node, source) {
  const full = source.getFullText();
  const ranges = ts.getLeadingCommentRanges(full, node.getFullStart()) ?? [];
  return ranges.map((r) => full.slice(r.pos, r.end)).join(" ").replace(/\/\/|\/\*+|\*+\//g, "").replace(/\s+/g, " ").trim();
}

/** { routes: [{method, path, handler, summary, requestBody, responses, source}], problems } */
export function readWebRoutes(repoRoot) {
  const code = readFileSync(`${repoRoot}/${SOURCE}`, "utf8");
  const source = ts.createSourceFile(SOURCE, code, ts.ScriptTarget.Latest, true);
  const handlers = new Map();
  ts.forEachChild(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name) handlers.set(node.name.text, node);
  });
  for (const [name, node] of [...handlers]) if (!ts.getJSDocCommentsAndTags(node).some(ts.isJSDoc) && !/^handle/.test(name)) handlers.set(name, node);
  const failures = failureStatuses(repoRoot);
  const routes = [];
  const problems = [];
  const visit = (node) => {
    if (ts.isIfStatement(node) && ts.isBinaryExpression(node.expression)) {
      const { method, path } = conditionParts(node.expression, source);
      if (method && path) {
        const name = handlerName(node.thenStatement);
        const handler = name ? handlers.get(name) : undefined;
        const scope = handler ?? node.thenStatement;
        const documented = handler ?? documentedCallee(node.thenStatement, handlers);
        const raw = (documented ? jsdocSummary(documented) : "") || leadingComment(node.thenStatement, source);
        const summary = raw.charAt(0).toUpperCase() + raw.slice(1);
        routes.push({
          method,
          path,
          handler: name ?? null,
          summary,
          requestBody: requestBodyFields(scope, source) ?? null,
          responses: responsesIn(scope, source, failures),
          source: { path: SOURCE, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 }
        });
        if (!summary) problems.push({ code: "route-without-summary", message: `${method} ${path} has no handler doc comment` });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const seen = new Set();
  return { routes: routes.filter((r) => !seen.has(`${r.method} ${r.path}`) && seen.add(`${r.method} ${r.path}`)), problems };
}
