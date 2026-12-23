/** Signatures, parameters and type parameters (model Signature / Parameter). */
import ts from "typescript";
import { parseDoc, plainDoc } from "./tsdoc.mjs";
import { normalize, plainType, TypeBuilder } from "./typetext.mjs";

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const flat = (node) => normalize(node.getText()).text;

export function typeText(ctx, node) {
  return new TypeBuilder(ctx.resolveRef, ctx.checker).node(node).build();
}

/** A type as the checker prints it. It writes `import("…")` with the full path of the checkout; the model keeps the part inside the repository. */
function checkedType(ctx, type, node) {
  const text = ctx.checker.typeToString(type, node, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope);
  return plainType(ctx.repoPrefixes.reduce((out, prefix) => out.replaceAll(`import("${prefix}`, 'import("'), text));
}

/** Inferred type of a node without an annotation. */
export function inferredType(ctx, node) {
  return checkedType(ctx, ctx.checker.getTypeAtLocation(node), node);
}

export function typeParameters(ctx, nodes, docs) {
  if (!nodes || nodes.length === 0) return undefined;
  return nodes.map((tp) => {
    const out = { name: tp.name.text };
    if (tp.constraint) out.type = typeText(ctx, tp.constraint);
    if (tp.default) out.default = clip(flat(tp.default), 300);
    const body = docs?.get(tp.name.text);
    if (body) out.doc = plainDoc(body);
    return out;
  });
}

/** Properties of an inline options object (`opts: { a: string; b?: number }`), one level. */
function inlineProperties(ctx, param, tags) {
  const type = param.type;
  if (!type || !ts.isTypeLiteralNode(type)) return undefined;
  const props = [];
  for (const m of type.members) {
    if (!ts.isPropertySignature(m) || !m.name) continue;
    const name = m.name.getText();
    const own = parseDoc(m, ctx);
    const dotted = tags.params.get(`${param.name.getText()}.${name}`);
    const entry = { name };
    if (m.type) entry.type = typeText(ctx, m.type);
    if (m.questionToken) entry.optional = true;
    if (own.tags.default !== undefined) entry.default = own.tags.default;
    const doc = own.doc ?? plainDoc(dotted);
    if (doc) entry.doc = doc;
    props.push(entry);
  }
  return props.length > 0 ? props : undefined;
}

export function makeParameter(ctx, param, index, tags) {
  const isId = ts.isIdentifier(param.name);
  const name = isId ? param.name.text : flat(param.name);
  let body = tags.params.get(name);
  if (body === undefined && !isId) {
    const plain = [...tags.params.entries()].filter(([k]) => !k.includes("."));
    body = plain[index]?.[1];
  }
  const out = { name };
  out.type = param.type ? typeText(ctx, param.type) : inferredType(ctx, param);
  if (param.questionToken || param.initializer) out.optional = true;
  if (param.initializer) out.default = clip(flat(param.initializer), 300);
  if (param.dotDotDotToken) out.rest = true;
  const doc = plainDoc(body);
  if (doc) out.doc = doc;
  const properties = inlineProperties(ctx, param, tags);
  if (properties) out.properties = properties;
  return out;
}

/**
 * Build a Signature for a function-like node. `opts.keyword` is printed before the name ("function"),
 * `opts.name` is the printed name (omit for call signatures), `opts.tags` the parsed doc tags.
 */
export function makeSignature(ctx, node, opts = {}) {
  const tags = opts.tags ?? parseDoc(node, ctx).tags;
  const isAsync = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
  const b = new TypeBuilder(ctx.resolveRef, ctx.checker);
  if (isAsync && opts.keyword) b.lit("async ");
  if (opts.keyword) b.lit(`${opts.keyword} `);
  if (opts.name) b.lit(opts.name);
  if (node.typeParameters?.length) {
    b.lit("<");
    node.typeParameters.forEach((tp, i) => {
      if (i) b.lit(", ");
      b.lit(tp.name.text);
      if (tp.constraint) b.lit(" extends ").node(tp.constraint);
      if (tp.default) b.lit(" = ").node(tp.default);
    });
    b.lit(">");
  }
  b.lit("(");
  node.parameters.forEach((p, i) => {
    if (i) b.lit(", ");
    if (p.dotDotDotToken) b.lit("...");
    b.lit(ts.isIdentifier(p.name) ? p.name.text : flat(p.name));
    if (p.questionToken) b.lit("?");
    if (p.type) b.lit(": ").node(p.type);
    if (p.initializer) {
      const init = flat(p.initializer);
      b.lit(init.length <= 60 ? ` = ${init}` : " = …");
    }
  });
  b.lit(")");
  const ret = returnType(ctx, node);
  if (ret.node) b.lit(": ").node(ret.node);
  else if (ret.inferred) b.lit(`: ${ret.inferred.text}`);
  const sig = { text: b.build() };
  const tps = typeParameters(ctx, node.typeParameters, tags.typeParams);
  if (tps) sig.typeParameters = tps;
  sig.parameters = node.parameters.map((p, i) => makeParameter(ctx, p, i, tags));
  const returns = {};
  if (ret.node) returns.type = typeText(ctx, ret.node);
  else if (ret.inferred) returns.type = ret.inferred;
  const rdoc = plainDoc(tags.returns);
  if (rdoc) returns.doc = rdoc;
  if (returns.type || returns.doc) sig.returns = returns;
  if (tags.throws.length > 0) {
    sig.throws = tags.throws.map((t) => {
      const e = {};
      if (t.type) e.type = { text: t.type };
      const d = plainDoc(t.doc);
      if (d) e.doc = d;
      return e;
    });
  }
  if (isAsync) sig.async = true;
  return sig;
}

function returnType(ctx, node) {
  if (node.type) return { node: node.type };
  if (ts.isConstructorDeclaration(node)) return {};
  try {
    const signature = ctx.checker.getSignatureFromDeclaration(node);
    if (signature) {
      const t = ctx.checker.getReturnTypeOfSignature(signature);
      return { inferred: checkedType(ctx, t, node) };
    }
  } catch {
    // fall through: a signature the checker cannot resolve has no return type to print
  }
  return {};
}

/** Overload declarations to document: the bodiless overload signatures when there are any, else all. */
export function overloadSet(decls) {
  const bodiless = decls.filter((d) => !d.body);
  return bodiless.length > 0 && bodiless.length < decls.length ? bodiless : decls;
}
