import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FILE_READ_OUTLINE_CHARS, readFileWindow } from "./file-read-outline.js";
import {
  createBaselineBashTools,
  LocalSandbox,
  registerCorePersonalTools,
  type JsonObject,
  type ToolExecutionContext,
} from "./index.js";

/** A source file of about 105,000 characters: imports, then many small exported functions. */
function largeSource(): string {
  const parts = [
    'import { readFile } from "node:fs/promises";',
    'export { helper } from "./helper.js";',
    "",
  ];
  for (let i = 1; i <= 300; i += 1) {
    parts.push("/** Does step " + i + ". */", `export function step${i}(input: string): string {`);
    for (let j = 0; j < 6; j += 1)
      parts.push(
        `  const value${j} = input.trim().slice(${j}).padEnd(40, "-"); // ${"x".repeat(20)}`,
      );
    parts.push("  return value0;", "}", "");
  }
  return parts.join("\n");
}

function context(sandbox: LocalSandbox): ToolExecutionContext {
  return {
    runId: "run_outline",
    traceId: "trace_outline",
    sessionId: "session_outline",
    sandbox,
    agent: { id: "outline", name: "Outline", instructions: "Read files.", model: "test" },
    remember: async (record) => ({
      ...record,
      id: "unused",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
    learn: async () => undefined,
  };
}

describe("file_read of a file too large for one read", () => {
  it("returns an outline with line numbers, not the first 40,000 characters", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-fileread-outline-"));
    try {
      const source = largeSource();
      expect(source.length).toBeGreaterThan(100_000);
      const registry = registerCorePersonalTools();
      const ctx = context(new LocalSandbox(root));
      await ctx.sandbox.writeFile("big.ts", source);
      const lines = source.split("\n").slice(0, -1); // the final newline ends the last line

      // A model that asks for 50,000 characters with no range still gets the map, not a 50,000-character head.
      for (const input of [{ path: "big.ts" }, { path: "big.ts", maxChars: 50_000 }]) {
        const read = (await registry.execute("file_read", input, ctx)).content as JsonObject;
        expect(read).toMatchObject({
          outline: true,
          truncated: true,
          totalLines: lines.length,
          nextOffset: 1,
        });
        const outline = read.content as string;
        expect(outline.length).toBeLessThanOrEqual(FILE_READ_OUTLINE_CHARS);
        expect(outline).not.toContain("import");
        expect(outline).not.toContain("const value");
        const first = outline.split("\n")[0]!;
        expect(first).toBe(
          `${lines.indexOf("export function step1(input: string): string {") + 1}: export function step1(input: string): string {`,
        );
        expect(String(read.notice)).toContain("offset and limit");
        expect(String(read.notice)).toContain("grep for a name");
      }

      // The line an outline entry names is the line a ranged read returns.
      const line = lines.indexOf("export function step42(input: string): string {") + 1;
      const ranged = (
        await registry.execute("file_read", { path: "big.ts", offset: line, limit: 3 }, ctx)
      ).content as JsonObject;
      expect(ranged.outline).toBeUndefined();
      expect(String(ranged.content).split("\n")[0]).toBe(
        "export function step42(input: string): string {",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the plain window for prose and data, and for reads that name a range", () => {
    const prose = Array.from(
      { length: 3_000 },
      (_, i) => `clause ${i + 1}: the parties agree to the terms`,
    ).join("\n");
    expect(readFileWindow(prose, { maxChars: 40_000, outline: true })).toMatchObject({
      startLine: 1,
      truncated: true,
    });
    expect(readFileWindow(prose, { maxChars: 40_000, outline: true }).outline).toBeUndefined();
    const source = largeSource();
    expect(readFileWindow(source, { maxChars: 40_000, outline: false }).outline).toBeUndefined();
    expect(readFileWindow(source, { maxChars: 40_000, outline: true }).outline).toBe(true);
    // A file that fits is still returned whole.
    expect(
      readFileWindow("export const a = 1;\n", { maxChars: 40_000, outline: true }),
    ).toMatchObject({ text: "export const a = 1;\n", truncated: false });
  });

  it("keeps the plain window when an outline would say less: one big class, or a short window asked for", () => {
    const methods = Array.from(
      { length: 900 },
      (_, i) => `  method${i}(input: number): number {\n    return input + ${i} * 1000;\n  }\n`,
    );
    const bigClass = ["export class Big {", ...methods, "}"].join("\n");
    const window = readFileWindow(bigClass, { maxChars: 40_000, outline: true });
    expect(window.outline).toBeUndefined();
    expect(window.text).toContain("method300(");
    const short = readFileWindow(largeSource(), { maxChars: 500, outline: true });
    expect(short.outline).toBeUndefined();
    expect(short.text).toContain("export function step1(");
  });

  it("outlines Markdown by its headings", () => {
    const doc = Array.from(
      { length: 400 },
      (_, i) => `## Section ${i + 1}\n\n${"Body text for the section. ".repeat(8)}\n`,
    ).join("\n");
    const window = readFileWindow(doc, { maxChars: 40_000, outline: true, path: "guide.md" });
    expect(window.outline).toBe(true);
    expect(window.text.split("\n").every((entry) => /^\d+: ## Section \d+$/u.test(entry))).toBe(
      true,
    );
  });
});

describe("shell timeoutMs", () => {
  it("tells the model the default and how long a typecheck or test suite needs", () => {
    const describeTimeout = (defaultTimeoutMs?: number) => {
      const shell = createBaselineBashTools(
        defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs },
      ).find((tool) => tool.name === "shell")!;
      return String(
        ((shell.inputSchema.properties as Record<string, JsonObject>).timeoutMs as JsonObject)
          .description,
      );
    };
    expect(describeTimeout()).toContain("default 60000");
    expect(describeTimeout()).toContain("600000");
    expect(describeTimeout(0)).toContain("no limit by default");
  });
});
