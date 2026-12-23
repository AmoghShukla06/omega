/** Structure-aware chunkers through the public dispatcher: code, JSON/JSONL, tabular, prose overlap, detection. */
import { describe, expect, it } from "vitest";
import { chunkMemoryDocument, chunkMemoryDocumentDetailed } from "./chunk-dispatch.js";
import { braceDefinitions, pythonDefinitions, isMemberDeclaration } from "./chunk-code.js";
import { parseDelimited } from "./chunk-tabular.js";
import { scanTopLevel } from "./chunk-json.js";
import { detectDocumentFormat, sniffContent } from "./detect-format.js";
import type { MemoryDocument } from "./types.js";

const doc = (id: string, text: string, extra: Partial<MemoryDocument> = {}): MemoryDocument => ({
  id,
  text,
  binding: { scope: "workspace", workspaceId: "w" },
  provenance: { sourceUri: "u", channel: "paste", actor: "a" },
  ...extra
});
const small = { targetTokens: 20, maxTokens: 40, overlapTokens: 0 };

describe("code chunker", () => {
  const ts = `import x from "y";\n\n/** Adds numbers. */\nexport function add(a: number, b: number) {\n  return a + b;\n}\n\nexport class Box {\n  open() {\n    return 1;\n  }\n}\n`;
  it("splits brace languages at top-level definitions and attaches the doc comment to its function", () => {
    const out = chunkMemoryDocumentDetailed(doc("c", ts, { fileName: "m.ts" }), small);
    expect(out.detection).toMatchObject({ format: "code", language: "typescript" });
    expect(out.chunks.map((c) => c.text)).toEqual([
      'import x from "y";',
      "/** Adds numbers. */\nexport function add(a: number, b: number) {\n  return a + b;\n}",
      "export class Box {\n  open() {\n    return 1;\n  }\n}"
    ]);
    expect(out.chunks[1]?.headingPath).toEqual(["m.ts", "function add"]);
    expect(out.chunks[2]?.headingPath).toEqual(["m.ts", "class Box"]);
    // offsets are true positions in the original text
    for (const c of out.chunks) expect(ts.slice(c.charStart, c.charEnd)).toContain(c.text);
  });
  it("splits python at def/class with the leading comment attached", () => {
    const py = `import os\n\n# helper\ndef a(x):\n    return x\n\nclass B:\n    def m(self):\n        return 2\n`;
    const out = chunkMemoryDocumentDetailed(doc("p", py, { fileName: "m.py" }), small);
    expect(out.detection.language).toBe("python");
    expect(out.chunks.map((c) => c.text)).toEqual(["import os", "# helper\ndef a(x):\n    return x", "class B:\n    def m(self):\n        return 2"]);
    expect(out.chunks[1]?.tags).toContain("a");
  });
  it("a definition over maxTokens is split on line boundaries and every part repeats the signature", () => {
    const body = Array.from({ length: 40 }, (_, i) => `  total += ${i};`).join("\n");
    const src = `function big() {\n  let total = 0;\n${body}\n  return total;\n}\n`;
    const chunks = chunkMemoryDocument(doc("big", src, { fileName: "big.js" }), { targetTokens: 30, maxTokens: 60, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThan(2);
    const joined = chunks.map((c) => c.text).join("\n");
    for (let i = 0; i < 40; i += 1) expect(joined).toContain(`total += ${i};`);
    // no source line is cut mid-way; continuation parts repeat the signature and say which part they are
    for (const c of chunks) {
      for (const line of c.text.split("\n")) {
        if (!/^\s*\/\/ \.\.\. continued \(part \d+\)$/.test(line)) expect(src).toContain(line);
      }
    }
    expect(chunks[1]?.text.startsWith("function big() {\n  // ... continued (part 2)\n")).toBe(true);
  });
  it("definition scanners expose names and member detection", () => {
    expect(braceDefinitions("export async function go() {\n}\nconst k = 1;\n").map((d) => d.name)).toEqual(["go", "k"]);
    expect(pythonDefinitions("def f():\n    pass\n\nclass C:\n    pass\n").map((d) => `${d.keyword} ${d.name}`)).toEqual(["def f", "class C"]);
    expect(isMemberDeclaration("  public static run(a, b) {")).toBe(true);
    expect(isMemberDeclaration("  if (x) {")).toBe(false);
  });
});

describe("JSON / JSONL chunkers", () => {
  it("a JSON array becomes one chunk per element when they exceed the target, with element boundary", () => {
    const out = chunkMemoryDocumentDetailed(doc("j", JSON.stringify([{ id: 1, name: "alpha" }, { id: 2, name: "beta" }]), { fileName: "d.json" }), small);
    expect(out.detection.format).toBe("json");
    expect(out.chunks.map((c) => [c.text, c.boundary, c.tags])).toEqual([
      ['{"id":1,"name":"alpha"}', "element", ["0"]],
      ['{"id":2,"name":"beta"}', "element", ["1"]]
    ]);
  });
  it("JSONL packs lines up to target and tags the line numbers", () => {
    const out = chunkMemoryDocumentDetailed(doc("jl", '{"a":1}\n{"a":2}\n{"a":3}\n', { fileName: "d.jsonl" }), small);
    expect(out.chunks.map((c) => c.text)).toEqual(['{"a":1}\n{"a":2}', '{"a":3}']);
    expect(out.chunks[0]?.tags).toEqual(["line 1", "line 2"]);
  });
  it("a DETECTED json that does not parse falls back to prose; a DECLARED one throws", () => {
    const fb = chunkMemoryDocumentDetailed(doc("bad", '{"a":1,', { fileName: "d.json" }), small);
    expect(fb.detection.format).toBe("prose");
    expect(fb.chunks[0]?.text).toBe('{"a":1,');
    expect(() => chunkMemoryDocument(doc("bad2", '{"a":1,', { format: "json" }), small)).toThrow(/MEMING_MALFORMED_STRUCTURE|json/i);
  });
  it("scanTopLevel respects strings containing brackets and commas", () => {
    const src = '[{"a":"x,]y"},[1,2],"s"]';
    const els = scanTopLevel(src, 0);
    expect(els.map((e) => e.text)).toEqual(['{"a":"x,]y"}', "[1,2]", '"s"']);
  });
});

describe("tabular chunker", () => {
  it("renders rows with the schema carried into every chunk and row ranges", () => {
    const out = chunkMemoryDocumentDetailed(doc("t", "a,b\n1,2\n3,4\n5,6\n", {}), small);
    expect(out.detection).toMatchObject({ format: "csv", delimiter: "," });
    expect(out.chunks.map((c) => c.text)).toEqual([
      "columns: a, b\nrows: 1-2 of 3\na: 1 | b: 2\na: 3 | b: 4",
      "columns: a, b\nrow: 3 of 3\na: 5 | b: 6"
    ]);
    expect(out.chunks.every((c) => c.rendered === true)).toBe(true);
  });
  it("a row wider than maxTokens is split by cell, carrying header and part numbers; no cell is lost or duplicated", () => {
    const hdr = "id," + Array.from({ length: 12 }, (_, i) => `c${i}`).join(",");
    const row = (n: number) => `${n},` + Array.from({ length: 12 }, (_, i) => `value ${i}`).join(",");
    const chunks = chunkMemoryDocument(doc("w", [hdr, row(1), row(2), row(3)].join("\n") + "\n", { fileName: "w.csv" }), { targetTokens: 20, maxTokens: 30, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.text.startsWith("columns: id, c0, c1"))).toBe(true);
    const row2 = chunks.filter((c) => c.text.includes("row: 2 of 3"));
    expect(row2.length).toBeGreaterThan(1);
    expect(row2[0]?.text).toContain("(part 1)");
    const cells = row2.flatMap((c) => c.text.split("\n").filter((l) => /^(id|c\d+): /.test(l)));
    expect(cells).toEqual(["id: 2", ...Array.from({ length: 12 }, (_, i) => `c${i}: value ${i}`)]);
  });
  it("parseDelimited honours quotes, embedded delimiters/newlines and escaped quotes", () => {
    const recs = parseDelimited('a,b\n"x,1","he said ""hi""\nthere"\n', ",");
    expect(recs.map((r) => r.cells)).toEqual([["a", "b"], ["x,1", 'he said "hi"\nthere']]);
  });
  it("a header-only table keeps its schema instead of producing zero chunks", () => {
    const chunks = chunkMemoryDocument(doc("h", "a,b,c\n", { format: "csv" }), small);
    expect(chunks.map((c) => c.text)).toEqual(["columns: a, b, c"]);
  });
  it("fewer than 3 rows is not a table for detection (stays prose)", () => {
    expect(chunkMemoryDocumentDetailed(doc("two", "name\tage\nann\t30\n", { fileName: "p.tsv" }), small).detection.format).toBe("prose");
  });
});

describe("prose chunker and dispatch", () => {
  it("heading path breadcrumbs and heading changes split chunks", () => {
    const out = chunkMemoryDocument(doc("m", "# Title\n\nHello world.\n\n## Sub\n\nMore text here."), small);
    expect(out.map((c) => [c.headingPath, c.text])).toEqual([[["Title"], "Hello world."], [["Title", "Sub"], "More text here."]]);
  });
  it("overlap carries the tail of the previous chunk and keeps charStart at the true origin", () => {
    const text = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} has some words in it.`).join("\n\n");
    const chunks = chunkMemoryDocument(doc("o", text), { targetTokens: 20, maxTokens: 40, overlapTokens: 5 });
    expect(chunks.length).toBeGreaterThan(2);
    const second = chunks[1];
    const first = chunks[0];
    expect(second?.charStart).toBeLessThan(first?.charEnd ?? 0);
    expect(text.slice(second?.charStart, second?.charEnd)).toContain(second?.text.split("\n\n").pop() as string);
  });
  it("formatAware:false forces the prose baseline", () => {
    const out = chunkMemoryDocumentDetailed(doc("n", "a,b\n1,2\n3,4\n5,6\n"), { ...small, formatAware: false });
    expect(out.chunks.every((c) => c.format === "prose")).toBe(true);
  });
  it("invalid configs are refused", () => {
    expect(() => chunkMemoryDocument(doc("x", "text"), { targetTokens: 50, maxTokens: 10 })).toThrow(/maxTokens/);
    expect(() => chunkMemoryDocument(doc("x", "text"), { targetTokens: 10, overlapTokens: 10 })).toThrow(/overlapTokens/);
    expect(() => chunkMemoryDocument(doc("x", "text"), { targetTokens: 0 })).toThrow();
  });
  it("is deterministic: same document, same ids and hashes", () => {
    const a = chunkMemoryDocument(doc("d", "# T\n\npara one.\n\npara two."), small);
    const b = chunkMemoryDocument(doc("d", "# T\n\npara one.\n\npara two."), small);
    expect(b).toEqual(a);
    expect(a[0]?.id).toBe("d#0");
  });
});

describe("detect-format", () => {
  it("content sniffing recognises JSON, JSONL and delimited text without an extension", () => {
    expect(sniffContent('[{"a":1},{"a":2}]').format).toBe("json");
    expect(sniffContent('{"a":1}\n{"a":2}\n').format).toBe("jsonl");
    expect(sniffContent("a,b\n1,2\n3,4\n").format).toBe("csv");
    expect(sniffContent("a\tb\n1\t2\n3\t4\n").format).toBe("tsv");
    expect(sniffContent("just some words").format).toBe("prose");
  });
  it("an extension claim the body contradicts is overruled with a stated reason", () => {
    const d = detectDocumentFormat(doc("z", "plain words, not json", { fileName: "z.json" }));
    expect(d.format).toBe("prose");
    expect(d.reason).toMatch(/does not parse as json/);
  });
});

describe("code chunker signature repeat (regression)", () => {
  it("a split python function repeats its def line, not the comment above it", () => {
    const body = Array.from({ length: 40 }, (_, i) => `    t += ${i}`).join("\n");
    const src = `# doc\ndef big(a):\n    t = 0\n${body}\n    return t\n`;
    const chunks = chunkMemoryDocument(doc("pybig", src, { fileName: "b.py" }), { targetTokens: 30, maxTokens: 60, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[1]?.text.startsWith("def big(a):\n  # ... continued (part 2)\n")).toBe(true);
  });
});

/** Runs `work` and expects it to take less time than reading `text` one character at a time, `passes` times over. */
function costsLessThanReading(text: string, passes: number, work: () => unknown): void {
  let seen = 0;
  const readFrom = performance.now();
  for (let pass = 0; pass < passes; pass += 1) for (let at = 0; at < text.length; at += 1) seen += text.charCodeAt(at);
  const reading = performance.now() - readFrom;
  expect(seen).toBeGreaterThan(0);
  const workFrom = performance.now();
  work();
  expect(performance.now() - workFrom).toBeLessThan(reading);
}

describe("markdown headings", () => {
  const headingOf = (line: string) => chunkMemoryDocument(doc("h", `${line}\n\nBody text.\n`, { fileName: "h.md" }), small)[0]?.headingPath;

  it("reads the title without the closing hashes and the blanks around it", () => {
    expect(["# Title", "#   Title  ", "## Title ##", "# Title ##  ", "# C#", "# a # b #"].map((line) => headingOf(line)?.at(-1)))
      .toEqual(["Title", "Title", "Title", "Title", "C", "a # b"]);
    expect(headingOf("#Title")).toEqual(headingOf("Title"));
  });

  it("reads a very long line in step with its length", () => {
    const long = 200_000;
    for (const line of [`# a${" ".repeat(long)}b`, `# ${"#".repeat(long)}b`, `# ${" ".repeat(long)}a\u2028b`]) {
      costsLessThanReading(line, 500, () => headingOf(line));
    }
  });
});
