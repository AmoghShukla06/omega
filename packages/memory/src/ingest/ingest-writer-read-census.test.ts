import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * round 5 (NAMES-1/2/3 and NAMES-4, fi-security ca58011a): the writer reads only the snapshot. Round 4's census
 * listed the names each ingest module reads from a caller's document or chunk (the literal `holder.name` form only,
 * NAMES-4); with the snapshot (snapshot.ts) the census is structural instead, whatever form a read takes:
 *
 * - `ingestChunkedDocument`, the one write path, replaces its `document` and `chunks` with their snapshots as its
 *   first two statements, before any other code in it runs, so every later read in it (and in what it calls) is of
 *   the snapshot;
 * - `ingestMemoryDocument` writes nothing itself: it checks and chunks the caller's document and returns
 *   `ingestChunkedDocument(...)`, which snapshots the document again and the chunks, then screens and writes;
 * - the write screen (`screenIngestDocumentFields`) is called once, in `ingestChunkedDocument`;
 * - every other ingest module that writes chunks does so through `ingestChunkedDocument`.
 *
 * Round 6 (SNAP-2, fi-security 8b981305): every public ingest entry takes its snapshot FIRST, before it validates or
 * chunks: `ingestMemoryDocument` its document, `ingestMemorySource` its source and spec, `ingestMemoryFeed` its spec,
 * each as its first statements, and no entry assigns the parameter again (so every later read is of the snapshot).
 *
 * Round 7 (fi-security 8adee8af): EXISTING-1, `ingestMemoryConversation` takes its conversation's snapshot as its first
 * statement too; NEW-1, only a deep snapshot (`snapshotOf`) is remembered as one, so the shallow source copy a connector
 * is handed is copied again by a document or chunk entry.
 */
const here = dirname(fileURLToPath(import.meta.url));
const modules = readdirSync(here).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".test-support.ts"));

/** The body of `export async function name(` in `source`, through its closing brace at the start of a line. */
function functionBody(source: string, name: string): string {
  return new RegExp(`export async function ${name}\\([\\s\\S]*?\\n}\\n`).exec(source)?.[0] ?? "";
}
/** Comments and string literals out, so only code is read. */
function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/`(?:[^`\\]|\\.)*`/g, "``");
}

/** SNAP-2: an entry's first statements are `expected` (its snapshots), and none of its parameters is assigned again. */
function entryFindings(file: string, body: string, expected: readonly string[]): string[] {
  if (body.length === 0) return [`${file}: public ingest entry not found`];
  const statements = body.slice(body.indexOf("{", body.indexOf("): Promise")) + 1).split(";").map((statement) => statement.trim());
  const findings: string[] = [];
  expected.forEach((snapshot, index) => {
    if (statements[index] !== snapshot) findings.push(`${file}: entry statement ${index + 1} is not \`${snapshot}\``);
    const name = snapshot.slice(0, snapshot.indexOf(" "));
    const assigned = [...body.matchAll(new RegExp(`(?<![\\w.$])${name}\\s*=(?!=)`, "g"))].length;
    if (assigned !== 1) findings.push(`${file}: \`${name}\` assigned ${assigned} times`);
  });
  return findings;
}

/** NEW-1: the set `snapshotOf` trusts is added to only in `snapshotOf`, after the deep copy is frozen. */
function trustFindings(snapshot: string): string[] {
  const adds = [...snapshot.matchAll(/madeSnapshots\.add\(/g)].length;
  const body = /function snapshotOf\([\s\S]*?\n}\n/.exec(snapshot)?.[0] ?? "";
  const inside = /freezeAll\(copies, bases\)[\s\S]*madeSnapshots\.add\(copy\)/.test(body);
  return adds === 1 && inside ? [] : [`snapshot.ts: madeSnapshots added to ${adds} times, ${inside ? "once" : "not"} after the deep copy is frozen in snapshotOf`];
}

/** The census findings for `pipeline` (the source of pipeline.ts) and the other modules' sources. */
function census(pipeline: string, others: ReadonlyMap<string, string>): string[] {
  const findings: string[] = [];
  const code = codeOf(pipeline);
  const chunked = functionBody(code, "ingestChunkedDocument");
  const statements = chunked.slice(chunked.indexOf("{", chunked.indexOf("): Promise")) + 1).split(";").map((statement) => statement.trim());
  if (statements[0] !== "document = snapshotIngestDocument(document)") findings.push("pipeline.ts: ingestChunkedDocument statement 1 is not the document snapshot");
  if (statements[1] !== "chunks = snapshotIngestChunks(chunks)") findings.push("pipeline.ts: ingestChunkedDocument statement 2 is not the chunks snapshot");
  const single = functionBody(code, "ingestMemoryDocument");
  findings.push(...entryFindings("pipeline.ts", single, ["document = snapshotIngestDocument(document)"]));
  if (single.length === 0 || /\.put\(|\bstore\b/.test(single) || !/return ingestChunkedDocument\(document, /.test(single)) findings.push("pipeline.ts: ingestMemoryDocument writes other than through ingestChunkedDocument");
  findings.push(...entryFindings("pipeline.ts", functionBody(code, "ingestMemoryConversation"), ["conversation = snapshotIngestConversation(conversation)"]));
  const screenCalls = [...code.matchAll(/screenIngestDocumentFields\(/g)].length;
  const screenInChunked = [...chunked.matchAll(/screenIngestDocumentFields\(/g)].length;
  if (screenCalls !== 1 || screenInChunked !== 1) findings.push(`pipeline.ts: screenIngestDocumentFields called ${screenCalls} times, ${screenInChunked} in ingestChunkedDocument`);
  for (const [file, source] of others) {
    const other = codeOf(source);
    if (file === "connector-registry.ts") findings.push(...entryFindings(file, functionBody(other, "ingestMemorySource"), ["source = snapshotIngestSource(source)", "spec = snapshotIngestSpec(spec)"]));
    if (file === "snapshot.ts") findings.push(...trustFindings(other));
    if (file === "source-pull.ts") findings.push(...entryFindings(file, functionBody(other, "ingestMemoryFeed"), ["spec = snapshotIngestSpec(spec)"]));
    if (/screenIngestDocumentFields\(/.test(other) && file !== "write-screen.ts") findings.push(`${file}: calls screenIngestDocumentFields`);
    if (/\.put\(/.test(other) && /MemoryChunk/.test(other) && !/ingestChunkedDocument\(/.test(other)) findings.push(`${file}: writes chunks without ingestChunkedDocument`);
  }
  return findings;
}

const pipelineSource = readFileSync(join(here, "pipeline.ts"), "utf8");
const otherSources = new Map(modules.filter((file) => file !== "pipeline.ts").map((file) => [file, readFileSync(join(here, file), "utf8")] as const));

describe("NAMES-1/2/3 and NAMES-4: the writer reads only the snapshot, census", () => {
  it("the write path replaces the caller's document and chunks with their snapshots first; the screen runs once, after it", () => {
    expect(modules.length).toBeGreaterThan(10);
    expect(census(pipelineSource, otherSources)).toEqual([]);
  });
  it("the census is not vacuous: a read before the snapshot, a late snapshot, a direct write or a second screen call fails it", () => {
    const snapshotLine = "document = snapshotIngestDocument(document); chunks = snapshotIngestChunks(chunks);";
    expect(pipelineSource).toContain(snapshotLine);
    const readFirst = pipelineSource.replace(snapshotLine, `void document.id; ${snapshotLine}`);
    expect(census(readFirst, otherSources)).toContain("pipeline.ts: ingestChunkedDocument statement 1 is not the document snapshot");
    const late = pipelineSource.replace(snapshotLine, "chunks = snapshotIngestChunks(chunks); document = snapshotIngestDocument(document);");
    expect(census(late, otherSources)).toContain("pipeline.ts: ingestChunkedDocument statement 2 is not the chunks snapshot");
    const direct = pipelineSource.replace("  return ingestChunkedDocument(document, outcome.chunks, options, {", "  await options.store.put(undefined as never);\n  return ingestChunkedDocument(document, outcome.chunks, options, {");
    expect(census(direct, otherSources)).toContain("pipeline.ts: ingestMemoryDocument writes other than through ingestChunkedDocument");
    const twice = pipelineSource.replace("export function conversationFactTimeout(", "function another() { screenIngestDocumentFields(undefined as never, undefined as never, undefined as never, []); }\nexport function conversationFactTimeout(");
    expect(census(twice, otherSources)).toContain("pipeline.ts: screenIngestDocumentFields called 2 times, 1 in ingestChunkedDocument");
  });
  it("SNAP-2: the census fails when a public entry reads its caller's object before the snapshot, takes it late or assigns it again", () => {
    const entry = "document = snapshotIngestDocument(document); assertIngestableDocument(document);";
    expect(pipelineSource).toContain(entry);
    expect(census(pipelineSource.replace(entry, `assertIngestableDocument(document); ${entry}`), otherSources))
      .toContain("pipeline.ts: entry statement 1 is not `document = snapshotIngestDocument(document)`");
    expect(census(pipelineSource.replace(entry, `${entry} document = { ...document };`), otherSources)).toContain("pipeline.ts: `document` assigned 2 times");
    const registry = otherSources.get("connector-registry.ts")!;
    const sourceEntry = "source = snapshotIngestSource(source); spec = snapshotIngestSpec(spec);";
    expect(registry).toContain(sourceEntry);
    const swap = (file: string, text: string) => new Map([...otherSources, [file, text]]);
    expect(census(pipelineSource, swap("connector-registry.ts", registry.replace(sourceEntry, "spec = snapshotIngestSpec(spec); source = snapshotIngestSource(source);"))))
      .toContain("connector-registry.ts: entry statement 1 is not `source = snapshotIngestSource(source)`");
    expect(census(pipelineSource, swap("connector-registry.ts", registry.replace(sourceEntry, "void spec.id; " + sourceEntry))))
      .toContain("connector-registry.ts: entry statement 1 is not `source = snapshotIngestSource(source)`");
    const feed = otherSources.get("source-pull.ts")!;
    const feedEntry = "spec = snapshotIngestSpec(spec);";
    expect(feed).toContain(feedEntry);
    expect(census(pipelineSource, swap("source-pull.ts", feed.replace(feedEntry, "void spec.feedId; " + feedEntry))))
      .toContain("source-pull.ts: entry statement 1 is not `spec = snapshotIngestSpec(spec)`");
    expect(census(pipelineSource, swap("source-pull.ts", feed.replace(feedEntry, `${feedEntry} spec = { ...spec };`))))
      .toContain("source-pull.ts: `spec` assigned 2 times");
  });
  it("EXISTING-1: the census fails when ingestMemoryConversation reads its conversation before the snapshot, takes none or assigns it again", () => {
    const entry = "conversation = snapshotIngestConversation(conversation);";
    expect(pipelineSource).toContain(entry);
    const expected = "pipeline.ts: entry statement 1 is not `conversation = snapshotIngestConversation(conversation)`";
    expect(census(pipelineSource.replace(entry, `void conversation.turns; ${entry}`), otherSources)).toContain(expected);
    expect(census(pipelineSource.replace(entry, ""), otherSources)).toContain(expected);
    expect(census(pipelineSource.replace(entry, ""), otherSources)).toContain("pipeline.ts: `conversation` assigned 0 times");
    const binding = "const binding = conversationBinding(ownField(conversation, \"binding\") as MemoryDocumentBinding);";
    expect(pipelineSource).toContain(binding);
    expect(census(pipelineSource.replace(binding, `${binding} conversation = { ...conversation };`), otherSources)).toContain("pipeline.ts: `conversation` assigned 2 times");
  });
  it("NEW-1: the census fails when a snapshot other than snapshotOf's frozen deep copy is trusted", () => {
    const snapshot = otherSources.get("snapshot.ts")!;
    const swap = (text: string) => new Map([...otherSources, ["snapshot.ts", text]]);
    expect(snapshot).toContain("madeSourceSnapshots.add(frozen);");
    expect(census(pipelineSource, swap(snapshot.replace("madeSourceSnapshots.add(frozen);", "madeSnapshots.add(frozen);"))))
      .toContain("snapshot.ts: madeSnapshots added to 2 times, once after the deep copy is frozen in snapshotOf");
    const deep = "  freezeAll(copies, bases);\n  madeSnapshots.add(copy);";
    expect(snapshot).toContain(deep);
    expect(census(pipelineSource, swap(snapshot.replace(deep, "  madeSnapshots.add(copy);\n  freezeAll(copies, bases);"))))
      .toContain("snapshot.ts: madeSnapshots added to 1 times, not after the deep copy is frozen in snapshotOf");
  });
});
