import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBaselineBashTools, createDeclinedWriteLedger, LocalSandbox, withDeclinedWriteEnforcement, type ToolDefinition, type ToolResult } from "@omega/core";
import { previewToolResult } from "./tool-output-preview.js";
import { approvalDeclineReason, sandboxPolicyRefusalReason } from "../approval-decline-copy.js";
import { toolCardBody } from "./tool-card-body.js";
import { deriveToolResultState } from "./tool-result-status.js";
import { summarizeToolResult } from "./tool-result-summary.js";
import { safeTuiText } from "./error-safety.js";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";

/**
 * DEFECT D regression. The owner asked "What do you remember of me?", `memory_status` ran, and the card
 * printed a wall of raw JSON. The tool is innocent (a structured receipt, no JSON.stringify anywhere) —
 * the controller pretty-printed the receipt and BYTE-SLICED it at 4000 chars, which made every downstream
 * `JSON.parse` presenter throw and bail to the raw envelope. These tests pin the ORDER OF OPERATIONS:
 * summarise the structured value FIRST, cap the prose after.
 */

/** A realistic `memory_status` receipt: >4000 chars pretty-printed, bulk in nested object KEYS. */
function bigMemoryStatusReceipt(): Record<string, unknown> {
  const evidenceBlock = (prefix: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < 24; i += 1) {
      out[`${prefix}FieldNumber${i}`] = `${prefix}-evidence-value-${i}-with-a-realistically-long-string`;
    }
    return out;
  };
  return {
    ok: true,
    protocol: "omega-chat-memory-status-tool/v0",
    memory: {
      recordCount: 12,
      learnedCount: 3,
      scopes: { counts: { workspace: 9, session: 3 } },
    },
    sharedBrain: { attached: true, shared: true },
    latestWorkflow: {
      memoryEvidence: evidenceBlock("memory"),
      organismEvidence: evidenceBlock("organism"),
      societyEvidence: evidenceBlock("society"),
      toolingEvidence: evidenceBlock("tooling"),
      signals: 0,
      noSecretReads: true,
    },
    nextActions: ["Use recall before answering questions about earlier sessions."],
  };
}

function toolResult(name: string, content: unknown): ToolResult {
  return { id: `${name}-1`, name, ok: true, content } as unknown as ToolResult;
}

describe("previewToolResult — never a raw JSON wall", () => {
  it("renders the memory_status BOARD for a receipt far larger than the old 4000-char cap", () => {
    const content = bigMemoryStatusReceipt();
    const pretty = JSON.stringify(content, null, 2);
    // Guard the premise: this receipt is exactly the size class that used to break the presenters.
    expect(pretty.length).toBeGreaterThan(4000);

    const preview = previewToolResult(toolResult("memory_status", content));

    expect(preview.output).toContain("memory records 12");
    expect(preview.output).toContain("conventions 3");
    expect(preview.output).toContain("workspace 9");
    expect(preview.output).toContain("brain y");
    expect(preview.output).toContain("Use recall before answering");
    // The wall is gone: no envelope keys, no truncation marker, and it fits on a card.
    expect(preview.output).not.toContain("protocol");
    expect(preview.output).not.toContain("omega-chat-memory-status-tool");
    expect(preview.output).not.toContain("…(truncated)");
    expect(preview.output.split("\n").length).toBeLessThanOrEqual(8);
  });

  it("keeps the FULL receipt in `raw` (parseable) so /verbose still shows the evidence", () => {
    const content = bigMemoryStatusReceipt();
    const preview = previewToolResult(toolResult("memory_status", content));

    expect(preview.raw).toBeDefined();
    expect(preview.raw).not.toContain("…(truncated)");
    // The key property the old byte-slice destroyed: the receipt must still PARSE.
    const reparsed = JSON.parse(preview.raw ?? "") as Record<string, unknown>;
    expect(reparsed["protocol"]).toBe("omega-chat-memory-status-tool/v0");
    // …and it must not be corrupted by the free-text redaction path a sliced string fell into.
    expect(preview.raw).toContain('"noSecretReads": true');
    expect(preview.raw).not.toContain("noSecretReads=[redacted]");
  });

  it("bounds an oversized nested payload before making a raw JSON copy", () => {
    const content = { ok: true, payload: { blob: "x".repeat(5_000_000) } };
    const preview = previewToolResult(toolResult("mcp_result", content));

    expect(preview.raw).toBeDefined();
    expect(preview.raw?.length ?? 0).toBeLessThanOrEqual(64_000);
    expect(preview.raw).toContain("…(truncated)");
    expect(JSON.parse(preview.raw ?? "").payload.blob).toContain("…(truncated)");
    expect(preview.output).toBe("ok: true");
  });

  it("keeps an escaped prefix and later scalar siblings within the receipt budget", () => {
    const content = { ok: true, data: '"a",\n'.repeat(20_000), exitCode: 1 };
    const preview = previewToolResult(toolResult("mcp_result", content));

    expect(preview.raw).toBeDefined();
    expect(preview.raw?.length ?? 0).toBeLessThanOrEqual(64_000);
    const receipt = JSON.parse(preview.raw ?? "") as Record<string, unknown>;
    expect(receipt.data).toEqual(expect.stringContaining("…(truncated)"));
    expect(receipt.data).toEqual(expect.stringContaining('"a",'));
    expect(receipt.exitCode).toBe(1);
  });

  it("keeps an array prefix when many short strings approach the receipt budget", () => {
    const lines = Array.from({ length: 128 }, (_, index) => `line-${index}-${"x".repeat(590)}`);
    const preview = previewToolResult(toolResult("mcp_result", { lines }));

    const receipt = JSON.parse(preview.raw ?? "") as { lines?: unknown[] };
    expect(Array.isArray(receipt.lines)).toBe(true);
    const kept = receipt.lines?.filter((line) => typeof line === "string" && line !== "…(truncated)") ?? [];
    expect(kept.length).toBeGreaterThan(0);
    expect(receipt.lines?.[0]).toEqual(expect.stringContaining("line-0-"));
    expect(receipt.lines?.at(-1)).toBe("…(truncated)");
  });

  it("keeps an object prefix when many short strings approach the receipt budget", () => {
    const content = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`key${index}`, "x".repeat(1_000)]),
    );
    const preview = previewToolResult(toolResult("mcp_result", content));

    const receipt = JSON.parse(preview.raw ?? "") as Record<string, unknown>;
    const kept = Object.keys(receipt);
    expect(kept.length).toBe(100);
    expect(receipt.key0).toEqual(expect.stringContaining("x"));
    expect(Object.values(receipt).some((value) => typeof value === "string" && value.includes("…(truncated)"))).toBe(true);
  });

  it("keeps a map prefix when large keys follow a large sibling", () => {
    const counts = Object.fromEntries(
      Array.from({ length: 128 }, (_, index) => [`/workspace/results/${"x".repeat(120)}-${index}`, index]),
    );
    const preview = previewToolResult(toolResult("mcp_result", { stdout: "x".repeat(45_000), counts }));

    const receipt = JSON.parse(preview.raw ?? "") as { counts?: Record<string, unknown> };
    const kept = Object.keys(receipt.counts ?? {}).filter((key) => key !== "…");
    expect(kept.length).toBeGreaterThan(0);
    expect(receipt.counts?.[kept[0] ?? ""]).toBe(0);
  });

  it("marks a truncated array after nested objects instead of emitting empty objects", () => {
    const results = Array.from({ length: 120 }, (_, index) => ({
      title: `Result ${index}`,
      snippet: "x".repeat(700),
    }));
    const preview = previewToolResult(toolResult("mcp_result", { results }));

    const receipt = JSON.parse(preview.raw ?? "") as { results?: unknown[] };
    expect(receipt.results?.some((item) => item === "…(truncated)")).toBe(true);
    expect(receipt.results?.some((item) => {
      return typeof item === "object" && item !== null && Object.keys(item).length === 0;
    })).toBe(false);
  });

  it("keeps a short nested object and later lines after a long string in an array", () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line-${index}-${"y".repeat(905)}`);
    const content = { items: ["x".repeat(80_000), { exitCode: 1 }, ...lines] };
    const preview = previewToolResult(toolResult("mcp_result", content));

    expect(preview.raw?.length ?? 0).toBeGreaterThan(62_000);
    expect(preview.raw?.length ?? 0).toBeLessThanOrEqual(64_000);
    const receipt = JSON.parse(preview.raw ?? "") as { items?: unknown[] };
    expect(receipt.items?.[0]).toEqual(expect.stringContaining("…(truncated)"));
    expect(receipt.items?.[1]).toEqual({ exitCode: 1 });
    expect(receipt.items?.slice(2)).toEqual(lines);
  });

  it("keeps a short nested object and later properties after a long string", () => {
    const files = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`/workspace/src/module-${index}/file.ts`, `modified ${"z".repeat(126)}`]),
    );
    const content = { stdout: "x".repeat(80_000), meta: { exitCode: 1 }, ...files };
    const preview = previewToolResult(toolResult("mcp_result", content));

    expect(preview.raw?.length ?? 0).toBeGreaterThan(62_000);
    expect(preview.raw?.length ?? 0).toBeLessThanOrEqual(64_000);
    const receipt = JSON.parse(preview.raw ?? "") as Record<string, unknown>;
    expect(receipt.stdout).toEqual(expect.stringContaining("…(truncated)"));
    expect(receipt.meta).toEqual({ exitCode: 1 });
    expect(receipt).toMatchObject(files);
  });

  describe("a cut never shows a credential that redaction hides", () => {
    // Placeholders assembled at runtime. Each is recognised only once the text after the cut is in view.
    const password = ["placeholder", "Pw", "7q".repeat(6)].join("");
    const jwt = ["eyJ", "hbGciOiJub25lIn0", ".", "eyJ", "zdWIiOiJwbGFjZWhvbGRlciIsInJvbGUiOiJhZG1pbiJ9", ".", "c2lnbmF0dXJl".repeat(3)].join("");
    const githubToken = ["gh", "p_", "Pl4c3h0ld3r".repeat(3), "Tok3n0"].join("");
    const lines = Array.from({ length: 60 }, (_, index) => `line-${index}-${"y".repeat(905)}`);
    const shapes = [
      { shape: "the string cap", content: (text: string) => ({ stdout: text }), read: (receipt: { stdout?: unknown }) => receipt.stdout },
      { shape: "sibling pressure", content: (text: string) => ({ items: [text, ...lines] }), read: (receipt: { items?: unknown[] }) => receipt.items?.[0] },
    ];
    const secrets = [
      { name: "a URL password", before: "postgres://appuser:", secret: password, after: "@db.internal:5432/app", cuts: [8, password.length] },
      { name: "a bare JWT", before: "token ", secret: jwt, after: "", cuts: [12, jwt.lastIndexOf(".")] },
      { name: "a prefixed key", before: "", secret: githubToken, after: "", cuts: [10, 19] },
    ];
    const cases = shapes.flatMap((shape) => secrets.flatMap((secret) => secret.cuts.map((cut) => ({ ...shape, ...secret, cut }))));

    function rawOf(content: unknown): string {
      return previewToolResult(toolResult("mcp_result", content)).raw ?? "";
    }

    it.each(cases)("hides $name cut after $cut chars under $shape", ({ content, read, before, secret, after, cut }) => {
      // Where this shape cuts a long string, measured on filler that has nothing to redact.
      const kept = read(JSON.parse(rawOf(content("x".repeat(200_000)))) as never);
      const cutAt = typeof kept === "string" ? kept.indexOf("…(truncated)") : -1;
      expect(cutAt).toBeGreaterThan(1_000);

      const prefix = `${"x".repeat(cutAt - before.length - cut - 1)} ${before}`;
      const raw = rawOf(content(`${prefix}${secret}${after} ${"x".repeat(70_000)}`));

      expect(raw).not.toContain(secret.slice(0, cut));
      const value = read(JSON.parse(raw) as never);
      expect(value).toEqual(expect.stringContaining("x".repeat(1_000)));
      expect(value).toEqual(expect.stringContaining("…(truncated)"));
    });

    it("hides a credential at the end of the redaction window when redaction shortens the text before it", () => {
      // Each home path redacts to `~`, so the redacted window is far shorter than the raw one.
      const paths = "/home/alice/ ".repeat(1_200);
      const windowEnd = 60_000 + 8_192;
      const before = "postgres://appuser:";
      const filler = "x".repeat(windowEnd - paths.length - before.length - password.length - 1);
      const raw = rawOf({ stdout: `${paths}${filler} ${before}${password}@db.internal:5432/app ${"x".repeat(70_000)}` });

      expect(raw).not.toContain(password.slice(0, 8));
      expect(JSON.parse(raw).stdout).toEqual(expect.stringContaining("…(truncated)"));
    });
  });

  describe("a cut never shows a value its credential-named key hides", () => {
    // Placeholders assembled at runtime: mixed-case alphanumerics, the shape of an opaque key.
    const opaque = (length: number): string => Array.from({ length }, (_, index) => "aZ3bY4cX5dW6eV7fU8gT9"[index % 21]).join("");
    const filler = Object.fromEntries(Array.from({ length: 62 }, (_, index) => [`k${index}`, "y".repeat(1_000)]));

    function receiptOf(content: unknown): { raw: string; receipt: Record<string, unknown> } {
      const raw = previewToolResult(toolResult("mcp_result", content)).raw ?? "";
      return { raw, receipt: JSON.parse(raw) as Record<string, unknown> };
    }

    it.each(["token", "private_key"])("hides a long `/`-leading opaque value under %s at the string cap", (key) => {
      const secret = opaque(70_000);
      const { raw, receipt } = receiptOf({ [key]: `/${secret}` });

      expect(raw).not.toContain(secret.slice(0, 24));
      expect(receipt[key]).toBe("[redacted]");
    });

    it("hides a `/`-leading opaque value under token when siblings force a cut", () => {
      const secret = opaque(2_000);
      const { raw, receipt } = receiptOf({ token: `/${secret}`, ...filler });

      expect(raw).not.toContain(secret.slice(0, 24));
      expect(receipt.token).toBe("[redacted]");
      expect(receipt.k0).toBe("y".repeat(1_000));
    });

    it("still shows a long harmless path under token, cut", () => {
      const { receipt } = receiptOf({ token: `/workspace/${"x".repeat(70_000)}` });

      expect(receipt.token).toEqual(expect.stringMatching(/^\/workspace\/x+…\(truncated\)$/u));
    });

    it("hides every value under a credential-named key too long to print whole", () => {
      const key = `token${"_".repeat(600)}`;
      const { raw, receipt } = receiptOf({ [key]: "plain placeholder words", list: { [key]: ["more plain words"] } });

      expect(raw).not.toContain("plain");
      const [cutKey] = Object.keys(receipt);
      expect(cutKey).toEqual(expect.stringContaining("…(truncated)"));
      expect(receipt[cutKey ?? ""]).toBe("[redacted]");
      expect(Object.values(receipt.list as Record<string, unknown>)).toEqual(["[redacted]"]);
    });

    const layouts = [
      { name: "token", content: (value: string, pad: string) => ({ token: value, ...filler, pad }), read: (receipt: Record<string, unknown>) => receipt.token },
      { name: "password", content: (value: string, pad: string) => ({ password: value, ...filler, pad }), read: (receipt: Record<string, unknown>) => receipt.password },
      { name: "a credentials list", content: (value: string, pad: string) => ({ credentials: [value], ...filler, pad }), read: (receipt: Record<string, unknown>) => (receipt.credentials as unknown[] | undefined)?.[0] },
    ];
    const urls = [
      { url: "a token-only userinfo URL", secret: opaque(43), before: (secret: string) => `https://${secret}`, after: `@git.example.test/org/repo.git?${"opt=1&".repeat(400)}` },
      { url: "an empty-user URL", secret: opaque(24), before: (secret: string) => `redis://:${secret}`, after: `@cache.example.test:6379/0?${"opt=1&".repeat(400)}` },
    ];
    const cases = layouts.flatMap((layout) => urls.map((url) => ({ ...layout, ...url })));

    it.each(cases)("hides $url under $name when the cut falls just before the `@`", ({ content, read, secret, before, after }) => {
      const head = before(secret);
      // Where this layout cuts a long harmless value; a later `pad` moves that cut back one char per char.
      const cutAt = (pad: string): number => String(read(receiptOf(content(`/${"x".repeat(5_000)}`, pad)).receipt)).indexOf("…(truncated)");
      const pad = "p".repeat(cutAt("") - head.length);
      expect(cutAt(pad)).toBe(head.length);

      const { raw, receipt } = receiptOf(content(`${head}${after}`, pad));

      expect(raw).not.toContain(secret.slice(0, 8));
      expect(read(receipt)).toBe("[redacted]");
    });

    describe("with terminal controls in the key", () => {
      // The final pass strips terminal sequences from the receipt before it reads a key, so a key can name
      // a credential only once stripped. C0 controls stay escaped in JSON, so that pass keeps them.
      const keys = [
        { name: "a C1 CSI before the name", key: "\u009b0mtoken", hidden: true },
        { name: "a C1 CSI inside the name", key: "to\u009b0mken", hidden: true },
        { name: "C1 CSI parameters inside the name", key: "pass\u009b1;2mword", hidden: true },
        ...["\u009d", "\u0090", "\u0098", "\u009e", "\u009f"].map((introducer) => ({
          name: `a C1 string sequence (${introducer.charCodeAt(0).toString(16)}) before the name`,
          key: `${introducer}ab\u009ctoken`,
          hidden: true,
        })),
        { name: "a C0 control inside the name", key: "to\u0000ken", hidden: true },
        { name: "a zero-width space inside the name", key: "to\u200bken", hidden: true },
        { name: "bidi controls around the name", key: "\u2066to\u202eken\u2069", hidden: true },
        { name: "DEL and a line separator inside the name", key: "to\u007fk\u2028en", hidden: true },
        { name: "a C0 CSI before the name", key: "\u001b[0mtoken", hidden: false },
      ];
      const layouts = [
        { layout: "at the string cap", length: 70_000, content: (key: string, value: string) => ({ [key]: value }) },
        { layout: "under sibling pressure", length: 2_000, content: (key: string, value: string) => ({ [key]: value, ...filler }) },
        { layout: "in a nested list", length: 70_000, content: (key: string, value: string) => ({ outer: { [key]: [value] } }) },
      ];
      const cases = layouts.flatMap((layout) => keys.map((key) => ({ ...layout, ...key })));

      it.each(cases)("judges $name $layout as the whole receipt shows it", ({ key, hidden, length, content }) => {
        const secret = opaque(length);
        const value = content(key, `/${secret}`);
        const { raw } = receiptOf(value);
        const probe = secret.slice(0, 24);

        // Uncut, the final pass judges the whole value under the stripped key.
        expect(safeTuiText(JSON.stringify(value, null, 2)).includes(probe)).toBe(!hidden);
        expect(raw.includes(probe)).toBe(!hidden);
        // The final pass reads the receipt exactly as written, so it judges what the writer judged.
        expect(sanitizeExternalTerminalText(raw)).toBe(raw);
      });

      it("keeps a sequence opened in one key from reaching into the next", () => {
        const { raw, receipt } = receiptOf({ "tok\u009d": 1, "\u009cen": `/${opaque(70_000)}` });

        expect(Object.keys(receipt)).toEqual(["tok", "en"]);
        expect(sanitizeExternalTerminalText(raw)).toBe(raw);
      });

      it("cuts a long string whose control sequence takes an escape's backslash", () => {
        const { raw, receipt } = receiptOf({ stdout: `\u009b"${"x".repeat(70_000)}` });

        expect(receipt.stdout).toEqual(expect.stringMatching(/^"x+…\(truncated\)$/u));
        expect(sanitizeExternalTerminalText(raw)).toBe(raw);
      });
    });

    describe("after a control sequence that takes an escape's backslash", () => {
      // The JSON round trip then fails to parse. The text after the sequence must still reach redaction whole,
      // as the final pass reads it.
      const jwt = ["eyJ", "hbGciOiJub25lIn0", ".", "eyJ", "zdWIiOiJwbGFjZWhvbGRlciIsInJvbGUiOiJhZG1pbiJ9", ".", "c2lnbmF0dXJl".repeat(3)].join("");
      const githubToken = ["gh", "p_", "Pl4c3h0ld3r".repeat(3), "Tok3n0"].join("");
      const controls = [
        { control: "a bare C1 CSI", prefix: "\u009b\"" },
        { control: "a C1 CSI with parameters", prefix: "\u009b1;2\"" },
        { control: "a C1 CSI that also takes a backslash", prefix: "\u009b\"\u009b\\" },
      ];

      function expectHidden(content: unknown, probe: string): void {
        const { raw } = receiptOf(content);
        expect(safeTuiText(JSON.stringify(content, null, 2))).not.toContain(probe);
        expect(raw).not.toContain(probe);
        expect(sanitizeExternalTerminalText(raw)).toBe(raw);
      }

      const values = [
        { name: "a prefixed key", secret: githubToken },
        { name: "a bare JWT", secret: jwt },
      ];
      const valueShapes = [
        { shape: "whole", content: (text: string) => ({ stdout: text }) },
        { shape: "cut", content: (text: string) => ({ stdout: `${text} ${"x".repeat(70_000)}` }) },
        { shape: "in a list under sibling pressure", content: (text: string) => ({ items: [`${text} ${"x".repeat(5_000)}`], ...filler }) },
      ];
      const valueCases = controls.flatMap((control) => values.flatMap((value) => valueShapes.map((shape) => ({ ...control, ...value, ...shape }))));

      it.each(valueCases)("hides $name after $control, $shape", ({ prefix, secret, content }) => {
        expectHidden(content(`${prefix}${secret}`), secret.slice(1, 13));
      });

      // A sequence that takes a backslash leaves the next one bare, and `\b` or `\t` read as an escape would
      // eat the first letter of the word that names the credential.
      const assignmentCases = ["bearer ", "token="].flatMap((label) => [
        { label, where: "first", text: (secret: string) => `\u009b"\u009b\\${label}${secret}` },
        { label, where: "last", text: (secret: string) => `\u009b\\${label}${secret}\u009b"` },
      ]).flatMap((assignment) => valueShapes.map((shape) => ({ ...assignment, ...shape })));

      it.each(assignmentCases)("hides the value after $label with the quote $where, $shape", ({ text, content }) => {
        const secret = opaque(60);
        expectHidden(content(text(secret)), secret.slice(0, 24));
      });

      it("still decodes the escapes left once the text as written names a credential", () => {
        const { raw } = receiptOf({ stdout: `\u009b"\u009b\\bearer ${opaque(60)}\n${githubToken}` });

        expect(raw).not.toContain(githubToken.slice(1, 13));
        expect(sanitizeExternalTerminalText(raw)).toBe(raw);
      });

      const keyShapes = [
        { shape: "whole", length: 500, content: (key: string, value: string) => ({ [key]: value }) },
        { shape: "at the string cap", length: 70_000, content: (key: string, value: string) => ({ [key]: value }) },
        { shape: "under sibling pressure", length: 2_000, content: (key: string, value: string) => ({ [key]: value, ...filler }) },
        { shape: "nested in a list of objects", length: 70_000, content: (key: string, value: string) => ({ outer: [{ [key]: value }] }) },
      ];
      const keyCases = controls.flatMap((control) => ["token", "refresh_token", "bearer_token", "password", "api_key"].flatMap((name) => keyShapes.map((shape) => ({ ...control, name, ...shape }))));

      it.each(keyCases)("hides the value under $name after $control, $shape", ({ prefix, name, length, content }) => {
        const secret = opaque(length);
        expectHidden(content(`${prefix}${name}`, `/${secret}`), secret.slice(0, 24));
      });
    });
  });

  it("condenses a large non-status receipt instead of dumping the envelope", () => {
    const results = Array.from({ length: 40 }, (_, i) => ({
      title: `Result number ${i} about the thing you searched for`,
      url: `https://example.com/${i}`,
      snippet: `A reasonably long snippet of text for result ${i} so the receipt exceeds any small cap.`,
    }));
    const preview = previewToolResult(toolResult("web_search", { ok: true, results }), "40 results");
    expect(JSON.stringify({ ok: true, results }, null, 2).length).toBeGreaterThan(4000);
    expect(preview.output).not.toContain('"snippet"');
    expect(preview.output).toContain("Result number 0");
  });

  it("keeps the MATCHED TEXT of a search hit — a grep must not condense into a list of filenames", () => {
    const content = {
      ok: true,
      matches: Array.from({ length: 30 }, (_, i) => ({
        path: `src/module-${i}.ts`,
        line: i + 1,
        text: `const TOOL_NEEDLE_4242 = ${i}; // the line the user actually searched for`,
      })),
      files: [],
    };
    const preview = previewToolResult(toolResult("file_search", content), "30 hits");
    expect(preview.output).toContain("TOOL_NEEDLE_4242");
    expect(preview.output).toContain("src/module-0.ts");
    expect(preview.output).not.toContain('"path"');
  });

  it("passes a unified diff through verbatim (filesTouchedInDiffs reads tool.output as a diff)", () => {
    const diff = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n";
    const preview = previewToolResult(toolResult("edit_file", { ok: true, evidence: { diff } }));
    expect(preview.output).toContain("diff --git a/x.ts b/x.ts");
    expect(preview.output).toContain("+++ b/x.ts");
    expect(preview.raw).toBeUndefined();
  });

  it("never emits a sliced JSON string (the shape that corrupted redaction and broke every parser)", () => {
    const content = bigMemoryStatusReceipt();
    const preview = previewToolResult(toolResult("memory_status", content));
    const trimmed = preview.output.trim();
    expect(trimmed.startsWith("{")).toBe(false);
    // Whatever the body is, the generic presenter must be able to render it without falling back to raw.
    expect(toolCardBody(preview.output, "memory").text).toBe(preview.output);
  });

  it("reduces a STRING envelope before capping — the managed-lane dump path", () => {
    const content = JSON.stringify(bigMemoryStatusReceipt(), null, 2);
    expect(content.length).toBeGreaterThan(4000);
    const preview = previewToolResult(toolResult("memory_status", content));
    expect(preview.output).toContain("memory records 12");
    expect(preview.output.trim().startsWith("{")).toBe(false);
    expect(preview.output).not.toContain("omega-chat-memory-status-tool");
    expect(preview.raw).toBeDefined();
    expect(JSON.parse(preview.raw ?? "")["protocol"]).toBe("omega-chat-memory-status-tool/v0");
  });

  it("leaves a catted JSON DOCUMENT string verbatim (not an envelope)", () => {
    const fileText = JSON.stringify({ name: "omega", version: "1.2.3", scripts: { build: "tsc" } }, null, 2);
    const preview = previewToolResult(toolResult("file_read", fileText), "read 6 lines");
    expect(preview.output).toContain('"name": "omega"');
    expect(preview.raw).toBeUndefined();
  });

  it("the live shell ls receipt shows the listing, never the JSON envelope — object or stringified", () => {
    const content = {
      exitCode: 0,
      timedOut: false,
      stdout: "total 24\ndrwxr-xr-x  6 me wheel  192 .\nREADME.md\nnotes.txt\npackage.json\n",
      stderr: "",
      evidence: { commandLine: ["bash", "-lc", "ls -la"], stdoutPreview: "total 24\n" }
    };
    for (const payload of [content, JSON.stringify(content, null, 2)]) {
      const preview = previewToolResult(toolResult("shell", payload));
      expect(preview.output).toContain("README.md");
      expect(preview.output).toContain("notes.txt");
      expect(preview.output.trim().startsWith("{")).toBe(false);
      expect(preview.output).not.toContain("commandLine");
      expect(preview.output).not.toContain('"exitCode"');
      expect(preview.raw).toBeDefined();
    }
  });
});

/**
 * GATE-CT-009 — the card the gate verifier read after pressing Esc at a consent overlay. A tool that
 * did not run is not a tool that failed, and "check the connection and configuration" is advice for
 * a problem the operator does not have.
 */
describe("a tool that did not run", () => {
  function output(name: string, error: string): string {
    return previewToolResult({ name, ok: false, error } as unknown as Parameters<typeof previewToolResult>[0]).output;
  }

  it("renders an operator decline as a decline, with the way to allow it", () => {
    const text = output("run_task_tree", "Declined: high-risk tool request not confirmed (writes_outside_workspace).");

    expect(text).toContain("was declined");
    expect(text).toContain("[TUI-TOOL-002]");
    // The reason the gate quoted is kept.
    expect(text).toContain("high-risk tool request not confirmed");
    // One next step that exists in this product.
    expect(text).toContain("choose once or session");
    // And none of the advice for a failure that did not happen.
    expect(text).not.toContain("TUI-TOOL-001");
    expect(text).not.toContain("Check the connection and configuration");
  });

  // Honest decline copy — three causes, three cards. Release persona sim: an edit card that the user
  // meant to approve read "did not get it", and a sandbox refusal was reported as the approval gate.
  describe("says WHY it did not run (approval-decline-copy.ts)", () => {
    it("the operator chose deny → 'you chose deny', re-askable", () => {
      const text = output("edit_file", approvalDeclineReason("the edit to dedupe.js", "denied", "legacy"));
      expect(text).toContain("was declined — you chose deny on its approval card");
      expect(text).toContain("[TUI-TOOL-002]");
      expect(text).toContain("choose once or session");
      expect(text).not.toContain("[TUI-TOOL-006]");
      expect(text).not.toContain("did not get it");
    });

    it.each(["interrupted", "timed_out"] as const)("no answer (%s) → 'got no answer', never 'you declined'", (cause) => {
      const text = output("edit_file", approvalDeclineReason("the edit to dedupe.js", cause, "legacy"));
      expect(text).toContain("did not run — its approval card got no answer");
      expect(text).toContain("[TUI-TOOL-006]");
      expect(text).toContain("Nobody declined it");
      expect(text).not.toContain("[TUI-TOOL-002]");
      expect(text).not.toContain("you chose deny");
      expect(text).not.toContain("TUI-TOOL-001");
    });

    it("sandbox policy refused before any prompt → the sandbox, and 'you were not asked'", () => {
      const text = output("shell", sandboxPolicyRefusalReason("Sandbox command is denied by policy: rm (find -delete)"));
      expect(text).toContain("was blocked by the sandbox — a policy rule refused it before any approval prompt, so you were not asked");
      expect(text).toContain("[TUI-TOOL-004]");
      expect(text).toContain("Sandbox command is denied by policy: rm (find -delete)");
      expect(text).not.toContain("[TUI-TOOL-002]");
      expect(text).not.toContain("declined");
    });
  });

  // Sweep flow f0021 — the gate's plan-mode refusal of `ls`, verbatim.
  it("renders a plan-mode refusal as the posture, not a connection failure", () => {
    const text = output("shell", "plan mode (read-only): proposing changes only — not executing. Switch posture (Shift+Tab or /mode) to act.");

    expect(text).toContain("Tool shell was not run — plan mode is read-only");
    expect(text).toContain("[TUI-TOOL-007]");
    expect(text).toContain("/mode default");
    expect(text).not.toContain("TUI-TOOL-001");
    expect(text).not.toContain("couldn't complete");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("renders a runtime skip as a skip, not a failure", () => {
    const text = output("find_files", "Tool call skipped: the shared tool-call budget was exhausted.");

    expect(text).toContain("was not run");
    expect(text).toContain("[TUI-TOOL-003]");
    expect(text).toContain("Nothing failed and nothing was changed");
    expect(text).not.toContain("Check the connection and configuration");
  });

  // GATE-CT-016 — the two denial strings the gate verifier read seven times across three sessions,
  // verbatim from core/sandbox.ts.
  it("renders a sandbox path denial as a denial, pointing at /sandbox", () => {
    const text = output("file_read", "Sandbox path escapes root: ../state/chat-input-history.jsonl");

    expect(text).toContain("was blocked by the sandbox");
    expect(text).toContain("[TUI-TOOL-004]");
    // The rule that fired, and the path it fired on, are kept.
    expect(text).toContain("Sandbox path escapes root: ../state/chat-input-history.jsonl");
    // The two commands that can actually change this outcome.
    expect(text).toContain("/sandbox");
    expect(text).toContain("/sandbox-add-read-dir");
    // And none of the boilerplate meant for a dropped command.
    expect(text).not.toContain("TUI-TOOL-001");
    expect(text).not.toContain("couldn't complete");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("renders an anti-leak denial the same way", () => {
    const text = output("shell", "Sandbox anti-leak policy forbids command referencing protected path: .env");

    expect(text).toContain("was blocked by the sandbox");
    expect(text).toContain("[TUI-TOOL-004]");
    expect(text).toContain("protected path: .env");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("does NOT claim the sandbox blocked a bare OS permission error", () => {
    // `isSandboxError` matches a raw EPERM; this card must not, or a real failure gets sent to
    // /sandbox, which cannot fix it.
    const text = output("file_write", "EPERM: operation not permitted, open '/etc/hosts'");

    expect(text).toContain("[TUI-TOOL-001]");
    expect(text).not.toContain("[TUI-TOOL-004]");
  });

  it("leaves a sandbox ARGUMENT error on the failure card", () => {
    // Not a policy refusal — the call was malformed, and that is a real failure.
    const text = output("file_read", "Sandbox byte-read maxBytes must be a positive safe integer; received -1");

    expect(text).toContain("[TUI-TOOL-001]");
    expect(text).not.toContain("[TUI-TOOL-004]");
  });

  it("does not call a command a write to the declined path when its effects are only unknown", async () => {
    const gate = withDeclinedWriteEnforcement<undefined>({
      ledger: createDeclinedWriteLedger(["/work/calc.ts"], "/work"),
      root: "/work",
      inner: () => ({ approved: true }),
    });
    const refused = async (command: string): Promise<string> => {
      const decision = await gate({ id: "a1", toolName: "shell", callId: "c1", arguments: { command }, reason: "test" }, undefined);
      expect(decision.approved, command).toBe(false);
      return output("shell", decision.reason ?? "");
    };

    const tests = await refused("npm test");
    expect(tests).toContain("Omega can't prove this command leaves that path alone. [TUI-TOOL-005]");
    expect(tests).toContain("Omega can't prove this command avoids calc.ts, which the operator declined a write to.");
    expect(tests).not.toContain("a write to this path");

    expect(await refused("echo hi > calc.ts")).toContain("you declined a write to this path earlier in this turn. [TUI-TOOL-005]");
  });

  // GATE-CT-018 — a decline the operator gave EARLIER IN THIS TURN, enforced now against a different
  // tool. It binds the rest of the turn only (persona sim multi-turn-refine: a conversation-long bind
  // refused the operator's own later request), so the card says how to re-open it: a new message.
  it("renders a carried-forward decline with the next steps that are actually true", () => {
    const text = output(
      "shell",
      "Declined earlier in this turn: the operator declined a write to hello.txt, so this command will not write it either."
    );

    expect(text).toContain("was refused");
    expect(text).toContain("you declined a write to this path earlier in this turn");
    expect(text).toContain("[TUI-TOOL-005]");
    expect(text).toContain("hello.txt");
    // Neither the fresh-decline card nor "closed for the conversation": both would be false here.
    expect(text).not.toContain("[TUI-TOOL-002]");
    expect(text).not.toContain("choose once or session");
    expect(text).not.toContain("in this conversation");
    expect(text).not.toContain("Check the connection and configuration");
    // What IS true.
    expect(text).toContain("Send a new message asking for it and the write goes back through the approval gate");
    expect(text).toContain("/mode full-access");
  });

  it("still renders a FRESH decline as a re-askable decline (GATE-CT-009 unchanged)", () => {
    const text = output("file_write", "Declined: the operator did not confirm the write to hello.txt.");

    expect(text).toContain("[TUI-TOOL-002]");
    expect(text).toContain("choose once or session");
    expect(text).not.toContain("[TUI-TOOL-005]");
    expect(text).not.toContain("TUI-TOOL-001");
  });

  it("leaves a REAL failure on the failure card, with the cause and no made-up next step", () => {
    const text = output("browser_click", "selector #submit did not match any element");

    expect(text).toContain("browser_click couldn't complete.");
    expect(text).toContain("[TUI-TOOL-001]");
    expect(text).not.toContain("Check the connection");
    // The cause is still carried, as it has been since the card started showing it.
    expect(text).toContain("selector #submit did not match any element");
  });
});


describe("DX8-CORE-04 bounded full bodies", () => {
  it.each(["plain", "object", "envelope"])("retains ordinary %s output beyond 4000 characters", (shape) => {
    const text = "body line\n".repeat(600) + "TAIL_DX8_PREVIEW";
    const receipt = { exitCode: 0, timedOut: false, stdout: text, stderr: "stderr fixture" };
    const content = shape === "plain" ? text : shape === "object" ? receipt : JSON.stringify(receipt);
    const preview = previewToolResult(toolResult("shell", content));
    expect(preview.output).toContain("TAIL_DX8_PREVIEW");
    expect(preview.output).not.toContain('"exitCode"');
    if (shape !== "plain") {
      expect(preview.output).toContain("stderr fixture");
      expect(JSON.parse(preview.raw!).stdout).toBe(text);
    }
  });
  it("retains up to the full-source safety bound with an explicit oversized marker", () => {
    const preview = previewToolResult(toolResult("file_read", "x".repeat(70_000)));
    expect(preview.output).toBe("x".repeat(64_000) + "\n…(truncated)");
  });
});

it("renders the released-worktree refusal in the expanded continuation card", () => {
  const result: ToolResult = { id: "continue-1", name: "continue_background_task", ok: true,
    content: { ok: false, id: "bg-1", reason: "worktree_released", status: "done" } };
  const preview = previewToolResult(result, "failed");
  expect(preview.output).toBe("not delivered: bg-1 worktree was released (worktree_released). Next: /background coder <task>");
  expect(JSON.parse(preview.raw ?? "")).toEqual(result.content);
});

describe("a tool that returns ok: false in its own content", () => {
  it("shows why an edit did not apply instead of \"done\"", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-edit-card-"));
    try {
      await writeFile(join(root, "notes.md"), "one\ntwo\n");
      const edit = createBaselineBashTools().find((tool) => tool.name === "edit_file");
      const content = await edit?.execute(
        { path: "notes.md", oldString: "three", newString: "four" },
        { sandbox: new LocalSandbox(root) } as unknown as Parameters<ToolDefinition["execute"]>[1],
      );
      const result: ToolResult = { id: "c1", name: "edit_file", ok: true, content: content ?? null };
      const summary = summarizeToolResult(result.name, result.content, result.ok);

      expect(deriveToolResultState(result)).toBe("failed");
      expect(summary).toMatch(/^failed · .*not found/u);
      expect(previewToolResult(result, summary).output).toMatch(/not found.*\(notes\.md\)/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the output a failed tool also returned, under the reason", () => {
    const content = { ok: false, error: "the check failed", stdout: "2 files scanned\n" };
    expect(previewToolResult({ id: "c1", name: "scan", ok: true, content }, "done").output)
      .toBe("the check failed\n2 files scanned");
  });

  it("masks a secret in the reason and removes terminal sequences, on the row and in the card", () => {
    const token = ["gh", "p_", "Pl4c3h0ld3r".repeat(3), "Tok3n0"].join("");
    const content = { ok: false, error: `\u001b[31mpush refused for ${token}\u001b[0m` };
    const summary = summarizeToolResult("sync", content);
    const preview = previewToolResult({ id: "c1", name: "sync", ok: true, content }, summary);
    for (const text of [summary, preview.output, preview.raw]) {
      expect(text).toContain("push refused for");
      expect(text).not.toContain(token.slice(0, 20));
      expect(text).not.toContain("\u001b");
    }
  });
  it("still prints a JSON document verbatim when it only looks like a failure", () => {
    const text = "{\"ok\":false,\"error\":\"example\"}";
    expect(previewToolResult({ id: "c1", name: "shell", ok: true, content: text }).output).toBe(text);
  });
});
