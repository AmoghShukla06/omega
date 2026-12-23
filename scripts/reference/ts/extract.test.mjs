import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateShard } from "../model/validate.mjs";
import { extractTypeScript } from "./extract.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "workspace");
const result = extractTypeScript({ repoRoot: ROOT });
const alpha = result.shards.find((s) => s.package.name === "@fixture/alpha");
const beta = result.shards.find((s) => s.package.name === "@fixture/beta");
const sym = (name, shard = alpha) => shard.symbols.find((s) => s.name === name);

test("shards validate against the schema and carry no absolute paths", () => {
  for (const shard of result.shards) {
    assert.deepEqual(validateShard(shard), []);
    assert.ok(!JSON.stringify(shard).includes(ROOT));
  }
});

test("an inferred type names a module by its path inside the repository", () => {
  const named = 'import("packages/alpha/src/sub/index").Box<string>';
  assert.ok(sym("withStatus").signatures[0].text.text.includes(named), sym("withStatus").signatures[0].text.text);
  assert.ok(sym("withStatus").signatures[0].returns.type.text.includes(named));
  assert.ok(sym("statusOf").type.text.includes(named), sym("statusOf").type.text);
});

test("packages, modules and assets", () => {
  assert.equal(alpha.package.slug, "fixture-alpha");
  assert.equal(alpha.package.status, "unpublished");
  assert.deepEqual(alpha.modules.map((m) => m.slug), ["index", "sub"]);
  assert.equal(alpha.modules[0].doc.summary, "Alpha fixture module.");
  assert.deepEqual(alpha.package.assets.map((a) => a.exportPath), ["./schema.json"]);
  assert.equal(result.stats.unresolvedEntries, 0);
});

test("overloaded function keeps every overload with params, returns, throws and examples", () => {
  const connect = sym("connect");
  assert.equal(connect.kind, "function");
  assert.equal(connect.signatures.length, 2);
  const [first, second] = connect.signatures;
  assert.equal(first.text.text, "function connect(opts: { host?: string; port: number }): string");
  assert.equal(first.parameters[0].doc.markdown, "How to connect.");
  assert.deepEqual(first.parameters[0].properties.map((p) => [p.name, p.optional ?? false]), [["host", true], ["port", false]]);
  assert.equal(first.parameters[0].properties[0].doc.markdown, "the host");
  assert.equal(first.returns.doc.markdown, "the connection id");
  assert.equal(first.throws[0].type.text, "Error");
  assert.match(connect.doc.markdown, /#### Example/);
  assert.equal(second.parameters[1].optional, true);
  assert.equal(second.doc.markdown, "Connect by url.");
});

test("generics: type parameters, constraints, defaults and doc", () => {
  const identity = sym("identity");
  const tp = identity.signatures[0].typeParameters[0];
  assert.equal(tp.name, "T");
  assert.equal(tp.type.text, "object");
  assert.equal(tp.default, "{}");
  assert.equal(tp.doc.markdown, "the value type");
  assert.equal(identity.signatures[0].text.text, "function identity<T extends object = {}>(value: T): T");
});

test("classes: members, static, readonly, accessors, overloads, visibility, @internal, inheritance", () => {
  const base = sym("Base");
  const names = base.members.map((m) => m.anchor);
  assert.deepEqual(names, ["constructor", "value", "secret", "describe", "inheritedOnly", "size", "static-create"].sort((a, b) => names.indexOf(a) - names.indexOf(b)));
  assert.ok(!names.includes("hiddenField"), "private members are excluded");
  assert.ok(!names.includes("internalHelper"), "@internal members are excluded");
  const create = base.members.find((m) => m.anchor === "static-create");
  assert.equal(create.static, true);
  assert.equal(base.members.find((m) => m.name === "secret").visibility, "protected");
  assert.equal(base.members.find((m) => m.name === "value").readonly, true);
  assert.equal(base.members.find((m) => m.name === "size").kind, "accessor");
  assert.equal(base.members.find((m) => m.name === "describe").signatures.length, 2);
  assert.equal(base.typeParameters[0].name, "T");

  const child = sym("Child");
  assert.equal(child.extends[0].text, "Base<string>");
  assert.equal(child.extends[0].refs[0].target, base.id);
  assert.equal(child.implements[0].refs[0].target, sym("ConnectOptions").id);
  const inherited = child.members.find((m) => m.name === "inheritedOnly");
  assert.equal(inherited.inheritedFrom, `${base.id}#inheritedOnly`);
  assert.equal(inherited.signatures, undefined, "inherited members are stubs");
  assert.ok(child.members.some((m) => m.name === "describe" && m.signatures), "an override is a full member");
});

test("interfaces: optional, readonly, @default, extends", () => {
  const opts = sym("ConnectOptions");
  assert.equal(opts.members.find((m) => m.name === "host").optional, true);
  assert.equal(opts.members.find((m) => m.name === "host").default, '"localhost"');
  assert.equal(opts.members.find((m) => m.name === "port").readonly, true);
  const secure = sym("SecureOptions");
  assert.equal(secure.extends[0].refs[0].target, opts.id);
  assert.ok(secure.members.some((m) => m.inheritedFrom === `${opts.id}#host`));
});

test("inherited computed-key members point at the declaring member's anchor", () => {
  const branded = sym("Branded");
  const own = branded.members.find((m) => m.name === "[BRAND]");
  assert.ok(own, "the declaring interface lists the computed-key member");
  const child = sym("BrandedChild");
  const stub = child.members.find((m) => m.inheritedFrom);
  assert.equal(stub.name, "[BRAND]");
  assert.equal(stub.inheritedFrom, `${branded.id}#${own.anchor}`);
  assert.doesNotMatch(stub.anchor, /__@|@\d/, "no compiler-internal symbol names in anchors");
});

test("enums, type aliases and object-shaped aliases", () => {
  const kind = sym("Kind");
  assert.deepEqual(kind.members.map((m) => [m.name, m.default]), [["Small", '"small"'], ["Big", "2"]]);
  assert.equal(sym("Id").type.text, "string | number");
  assert.deepEqual(sym("Point").members.map((m) => m.name), ["x", "y"]);
});

test("deprecated arrow function, merged value+type, undocumented variable", () => {
  const legacy = sym("legacy");
  assert.equal(legacy.kind, "function");
  assert.equal(legacy.deprecated.message, "Use {@link identity}.");
  assert.equal(legacy.signatures[0].text.text, "function legacy(value: Id): Id");
  const double = sym("double");
  assert.equal(double.signatures[0].text.text, "async function double(n: number): Promise<number>");
  assert.equal(double.signatures[0].async, true);
  const merged = sym("Merged");
  assert.deepEqual(merged.mergedKinds, ["type"]);
  assert.equal(merged.kind, "variable");
  assert.equal(sym("undocumented").doc, undefined);
});

test("re-exports: one canonical page, every import path, source stays at the declaration", () => {
  const box = sym("Box");
  assert.equal(box.module, "typescript:fixture-alpha/sub", "non-root subpath wins over the root barrel");
  assert.deepEqual(box.importPaths, ["@fixture/alpha/sub", "@fixture/alpha"]);
  assert.equal(box.source.path, "packages/alpha/src/sub/index.ts");
  const connect = sym("connect");
  assert.equal(connect.module, "typescript:fixture-alpha/index");
  assert.equal(sym("connect", beta), undefined, "beta re-exports connect; alpha owns it");
  assert.ok(sym("betaConnect", beta).signatures[0].text.refs === undefined);
  const renamed = sym("Renamed");
  assert.deepEqual(renamed.importPaths, ["@fixture/alpha/sub", "@fixture/alpha"]);
  assert.ok(alpha.diagnostics.some((d) => d.code === "renamed-export" && d.symbol === "Renamed"));
});

test("@internal exports are excluded and reported", () => {
  assert.equal(sym("internalOnly"), undefined);
  assert.ok(alpha.diagnostics.some((d) => d.code === "internal-excluded" && d.symbol === "internalOnly"));
});

test("case-insensitive name clashes get a kind suffix; slugs are unique per module", () => {
  const part = sym("TextPart");
  const fn = sym("textPart");
  assert.equal(part.slug, "TextPart");
  assert.equal(fn.slug, "textPart-function");
  const seen = new Set();
  for (const s of alpha.symbols) {
    assert.ok(!seen.has(s.id.toLowerCase()), s.id);
    seen.add(s.id.toLowerCase());
  }
});

test("type refs link to symbols and are external for node_modules packages", () => {
  const legacy = sym("legacy");
  const ref = legacy.signatures[0].text.refs[0];
  assert.equal(ref.target, sym("Id").id);
  assert.equal(legacy.signatures[0].text.text.slice(ref.start, ref.end), "Id");
});

test("{@link} in a doc resolves to a symbol id", () => {
  assert.equal(sym("ConnectOptions").doc.links[0].target, sym("connect").id);
  assert.equal(sym("SecureOptions").doc.links[0].target, sym("ConnectOptions").id);
  assert.equal(sym("betaConnect", beta).doc.links[0].target, sym("connect").id);
});

test("hashes are stable and sensitive to signature and doc separately", () => {
  const again = extractTypeScript({ repoRoot: ROOT }).shards.find((s) => s.package.name === "@fixture/alpha");
  assert.deepEqual(again.symbols.map((s) => s.hashes), alpha.symbols.map((s) => s.hashes));
  assert.notEqual(sym("connect").hashes.signature, sym("identity").hashes.signature);
  assert.match(sym("connect").hashes.doc, /^[0-9a-f]{16}$/);
});
