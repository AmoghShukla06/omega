import { describe, expect, it } from "vitest";
import { toolCardBody, isOmegaWireEnvelope, formatToolOutput } from "./tool-card-body.js";

describe("toolCardBody", () => {
  it("leaves non-JSON output exactly as it is (stdout / prose / diffs)", () => {
    const raw = "total 24\ndrwxr-xr-x  5 me staff  160 Jul 27 05:25 .";
    expect(toolCardBody(raw)).toEqual({ text: raw, condensed: false });
  });

  it("does not parse a bare scalar that merely happens to be valid JSON", () => {
    expect(toolCardBody("42")).toEqual({ text: "42", condensed: false });
    expect(toolCardBody("null")).toEqual({ text: "null", condensed: false });
  });

  it("leaves malformed JSON alone rather than swallowing it", () => {
    const raw = '{"path": "index.js"';
    expect(toolCardBody(raw)).toEqual({ text: raw, condensed: false });
  });

  it("shows the FILE TEXT for a read envelope — never `evidence`/`contentBytes`/`lineNumbers`", () => {
    // The exact shape observed in a live first-run transcript.
    const raw = JSON.stringify(
      {
        path: "index.js",
        content: "1: export function add(a,b){return a+b}\n",
        evidence: {
          path: "index.js",
          contentPreview: "1: export function add(a,b){return a+b}\n",
          contentBytes: 37,
          lineNumbers: { start: 1, end: 1 }
        }
      },
      null,
      2
    );
    const body = toolCardBody(raw, "1 line");
    expect(body.condensed).toBe(true);
    expect(body.text).toBe("1: export function add(a,b){return a+b}");
    expect(body.text).not.toContain("evidence");
    expect(body.text).not.toContain("contentBytes");
    expect(body.text).not.toContain("lineNumbers");
  });

  it("shows a directory LISTING for a list envelope, one entry per line", () => {
    const raw = JSON.stringify({ path: ".", entries: [".git", "index.js", "package.json"] });
    expect(toolCardBody(raw, "3 items")).toEqual({
      text: ".git\nindex.js\npackage.json",
      condensed: true
    });
  });

  it("keeps stdout AND stderr for a shell envelope so a failure still explains itself", () => {
    const raw = JSON.stringify({ exitCode: 1, stdout: "building…\n", stderr: "error: missing module" });
    const body = toolCardBody(raw, "exit 1");
    expect(body.text).toBe("building…\nerror: missing module");
    expect(body.text).not.toContain("exitCode");
  });

  it("falls back to the controller's summary when an object has nothing showable", () => {
    const raw = JSON.stringify({ evidence: { receiptId: "r-1" } });
    expect(toolCardBody(raw, "written")).toEqual({ text: "written", condensed: true });
  });

  it("falls back to scalar fields (never the envelope) when there is no summary either", () => {
    const raw = JSON.stringify({ ok: true, path: "notes.md", evidence: { receiptId: "r-1" } });
    const body = toolCardBody(raw);
    expect(body.text).toBe("ok: true\npath: notes.md");
    expect(body.text).not.toContain("receiptId");
  });

  it("renders a bare JSON array as lines", () => {
    expect(toolCardBody(JSON.stringify(["a.ts", "b.ts"]))).toEqual({ text: "a.ts\nb.ts", condensed: true });
  });

  it("treats empty output as empty (the card shows only its header)", () => {
    expect(toolCardBody("")).toEqual({ text: "", condensed: false });
  });

  it("never returns a string containing the two-space JSON indentation of an object envelope", () => {
    const raw = JSON.stringify({ path: "a", evidence: { a: 1 } }, null, 2);
    expect(toolCardBody(raw, "done").text).not.toMatch(/^\s*\{/);
  });

  it("the live shell `ls -la` receipt is a wire envelope (evidence + timedOut), not a JSON document", () => {
    const raw = JSON.stringify({
      exitCode: 0,
      timedOut: false,
      stdout: "total 24\ndrwxr-xr-x  6 me wheel  192 .\nREADME.md\nnotes.txt\npackage.json\n",
      stderr: "",
      evidence: { commandLine: ["bash", "-lc", "ls -la"], stdoutPreview: "total 24\n" }
    }, null, 2);
    expect(isOmegaWireEnvelope(raw)).toBe(true);
    const body = toolCardBody(raw);
    expect(body.condensed).toBe(true);
    expect(body.text).toContain("README.md");
    expect(body.text).toContain("notes.txt");
    expect(body.text).not.toContain("exitCode");
    expect(body.text).not.toContain("commandLine");
    expect(body.text).not.toMatch(/^\s*\{/);
  });

  it("leaves a catted JSON DOCUMENT verbatim — no envelope marker means it is content, not wire format", () => {
    // `cat package.json` / a JSON API response arriving as a bare string (managed lane, string-content
    // tools): the object has nothing the reducer recognizes AND no Omega envelope marker, so swapping
    // it for a summary or outline would eat the exact bytes the user asked to see.
    const raw = JSON.stringify({ name: "omega", version: "1.2.3", scripts: { build: "tsc" } }, null, 2);
    expect(toolCardBody(raw, "read 5 lines")).toEqual({ text: raw, condensed: false });
  });

  it("still reduces a marker-bearing envelope with nothing showable to the summary (never the envelope)", () => {
    const raw = JSON.stringify({ protocol: "omega-memory/v0", receiptId: "r-1" }, null, 2);
    expect(toolCardBody(raw, "remembered")).toEqual({ text: "remembered", condensed: true });
  });

  it("still outlines a marker-bearing opaque object when there is no summary (MCP receipts keep their hint)", () => {
    const raw = JSON.stringify({ evidence: { receiptId: "r-1" }, data: { a: 1, b: 2 } }, null, 2);
    const body = toolCardBody(raw);
    expect(body.condensed).toBe(true);
    expect(body.text).toContain("data:");
    expect(body.text).not.toContain("receiptId");
    expect(body.text).not.toMatch(/^\s*\{/);
  });

  it("renders object rows as human lines, never compact JSON", () => {
    const raw = JSON.stringify({
      matches: [
        { path: "src/a.ts", line: 4, text: "const NEEDLE = 1" },
        { path: "src/b.ts", line: 9, text: "const NEEDLE = 2" }
      ]
    });
    const body = toolCardBody(raw, "2 hits");
    expect(body.condensed).toBe(true);
    expect(body.text).toContain("src/a.ts:4 · const NEEDLE = 1");
    expect(body.text).not.toContain('"path"');
    expect(body.text).not.toMatch(/^\s*\{/);
  });

  it("pretty-prints JSON-lines records as separate blocks without changing non-JSON text", () => {
    const records = Array.from({ length: 50 }, (_, index) => JSON.stringify({ index, ok: true }));
    const raw = records.join("\n");
    const formatted = formatToolOutput(raw);

    expect(formatted).toContain('{\n  "index": 0,\n  "ok": true\n}');
    expect(formatted).toContain('{\n  "index": 49,\n  "ok": true\n}');
    expect(formatted.split("\n\n")).toHaveLength(50);
    expect(formatToolOutput("plain output\nwith two lines")).toBe("plain output\nwith two lines");
  });

  it("leaves scalar line output, such as seq or jq ids, exactly as printed", () => {
    const seq = Array.from({ length: 50 }, (_, index) => String(index + 1)).join("\n");
    expect(formatToolOutput(seq)).toBe(seq);
    expect(formatToolOutput('"a"\n"b"')).toBe('"a"\n"b"');
    expect(formatToolOutput("42")).toBe("42");
  });

  it("never re-serializes a number that would read back differently", () => {
    const snowflake = '{"id":12345678901234567890,"name":"x"}';
    expect(formatToolOutput(snowflake)).toBe(snowflake);
    expect(formatToolOutput('[{"v":1e400}]')).toBe('[{"v":1e400}]');
    expect(formatToolOutput('{"price":1.50}')).toBe('{"price":1.50}');
    expect(formatToolOutput('{"id":12345678901234567890}\n{"id":2}')).toBe('{"id":12345678901234567890}\n{"id":2}');
    // Digits inside strings are text, not numbers.
    expect(formatToolOutput('{"id":"12345678901234567890","n":2}')).toBe('{\n  "id": "12345678901234567890",\n  "n": 2\n}');
  });
});
