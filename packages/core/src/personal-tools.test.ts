import { chmod, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LocalSandbox,
  type Sandbox,
  builtInPersonalToolManifest,
  createToolMediaAdmissionBudget,
  createToolPermissionPrompt,
  EXTRACT_PDF_MAX_BYTES,
  FILE_READ_MAX_BYTES,
  listBuiltInPersonalTools,
  registerCorePersonalTools,
  requiredPermissionsForBuiltInTools,
  VIEW_IMAGE_MAX_BYTES,
  type AgentSpec,
  type JsonObject,
  type LearningItem,
  type LearningSignal,
  type MemoryRecord,
  type ModelProvider,
  type ModelRequest,
  type ToolExecutionContext
} from "./index.js";
import { sheetToXlsx } from "./harness-os/deliverables/sheet/xlsx.js";
import { XLSX_MAX_SOURCE_BYTES } from "./spreadsheet-extractor.js";

describe("built-in personal tools", () => {
  it("defines the personal laptop tool surface under one permission and evidence model", () => {
    const manifest = builtInPersonalToolManifest();
    const ids = (manifest.tools as JsonObject[]).map((tool) => tool.id);

    expect(ids).toEqual(
      expect.arrayContaining([
        "personal.files",
        "personal.terminal",
        "personal.browser",
        "personal.desktop",
        "personal.clipboard",
        "personal.productivity",
        "personal.media-capture",
        "personal.devices"
      ])
    );
    expect(listBuiltInPersonalTools({ surface: "desktop" }).map((tool) => tool.id)).toContain("personal.desktop");
    // The desktop group ships in @omega/computer-use-provider (a Docker desktop), so it needs that adapter.
    expect(listBuiltInPersonalTools({ tool: "computer_click" }).map((tool) => tool.id)).toEqual(["personal.desktop"]);
    expect(listBuiltInPersonalTools({ status: "adapter-required" }).map((tool) => tool.id)).toEqual(["personal.desktop"]);
    expect(listBuiltInPersonalTools({ tool: "browser_drag" }).map((tool) => tool.id)).toEqual(["personal.browser"]);
    expect(listBuiltInPersonalTools({ tool: "browser_close_tab" }).map((tool) => tool.id)).toEqual(["personal.browser"]);
    expect(listBuiltInPersonalTools({ tool: "browser_dom_query" }).map((tool) => tool.id)).toEqual(["personal.browser"]);
    expect(listBuiltInPersonalTools({ tool: "extract_pdf" }).map((tool) => tool.id)).toEqual(["personal.files"]);
    expect(listBuiltInPersonalTools({ tool: "extract_spreadsheet" }).map((tool) => tool.id)).toEqual(["personal.files"]);
    expect(listBuiltInPersonalTools({ status: "ready" }).map((tool) => tool.id)).toEqual(["personal.files", "personal.terminal", "personal.browser"]);
    expect(requiredPermissionsForBuiltInTools(["terminal_exec", "file_write"]).map((permission) => permission.id)).toEqual(
      expect.arrayContaining(["terminal.execute", "workspace.write"])
    );
  });

  it("builds trusted permission prompts from structured metadata", () => {
    const prompt = createToolPermissionPrompt("terminal_exec", {
      command: "node",
      args: ["-e", "console.log('ok')"]
    });

    expect(prompt).toMatchObject({
      toolName: "terminal_exec",
      risk: "high",
      argumentKeys: ["command", "args"]
    });
    expect(prompt.permissions[0]).toMatchObject({
      id: "terminal.execute",
      surface: "terminal",
      scope: "sandbox"
    });
    expect(prompt.evidence.kinds).toEqual(expect.arrayContaining(["command", "stdout", "stderr"]));
  });

  it("registers core sandbox tools with permission annotations and bounded evidence", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-personal-tools-"));
    try {
      const registry = registerCorePersonalTools();
      const schema = registry.schemas(["terminal_exec"])[0]!;
      expect(schema.metadata?.annotations).toMatchObject({
        risk: "high",
        permissions: [expect.objectContaining({ id: "terminal.execute" })],
        evidence: expect.objectContaining({ required: true })
      });

      const context = toolContext(new LocalSandbox(root));
      const write = await registry.execute(
        "file_write",
        {
          path: "notes/result.txt",
          content: "omega"
        },
        context
      );
      expect(write.ok).toBe(true);
      expect(write.content).toMatchObject({ path: "notes/result.txt", bytes: 5 });
      await context.sandbox.writeFile("notes/a.txt", "a");
      await context.sandbox.writeFile("notes/b.txt", "b");
      await context.sandbox.writeFile("notes/c.txt", "c");

      const list = await registry.execute("file_list", { path: "notes", offset: 1, maxEntries: 2 }, context);
      expect(list.ok).toBe(true);
      expect(list.content).toMatchObject({
        path: "notes",
        entries: ["b.txt", "c.txt"],
        totalEntries: 4,
        offset: 1,
        maxEntries: 2,
        truncated: true,
        omittedEntries: 2,
        nextOffset: 3,
        evidence: expect.objectContaining({
          path: "notes",
          totalEntries: 4,
          omittedEntries: 2
        })
      });

      const read = await registry.execute("file_read", { path: "notes/result.txt" }, context);
      expect(read.ok).toBe(true);
      expect(read.content).toMatchObject({ path: "notes/result.txt", content: "omega" });

      const del = await registry.execute("file_delete", { path: "notes/a.txt" }, context);
      expect(del.ok).toBe(true);
      expect(del.content).toMatchObject({ path: "notes/a.txt", deleted: true });
      // The file is actually gone (a subsequent read fails).
      await expect(context.sandbox.readFile("notes/a.txt")).rejects.toThrow();

      const run = await registry.execute(
        "terminal_exec",
        {
          command: process.execPath,
          args: [
            "-e",
            "const chunks=[]; process.stdin.on('data', d => chunks.push(d)); process.stdin.on('end', () => process.stdout.write('argv-safe:' + Buffer.concat(chunks).toString()));"
          ],
          stdin: "hello"
        },
        context
      );
      expect(run.ok).toBe(true);
      expect(run.content).toMatchObject({
        exitCode: 0,
        stdout: "argv-safe:hello",
        evidence: expect.objectContaining({
          stdoutPreview: "argv-safe:hello"
        })
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes a large text file through overwrite and append chunks", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-filewrite-chunks-"));
    try {
      const registry = registerCorePersonalTools();
      const context = toolContext(new LocalSandbox(root));
      const schema = registry.schemas(["file_write"])[0]!;
      expect(schema.description).toContain('mode: "append"');

      const firstChunk = "first line\n".repeat(1_000);
      const secondChunk = "second line\n".repeat(1_000);
      const first = await registry.execute("file_write", { path: "large.txt", content: firstChunk }, context);
      const second = await registry.execute(
        "file_write",
        { path: "large.txt", content: secondChunk, mode: "append" },
        context
      );

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(second.content).toMatchObject({ mode: "append", totalBytes: Buffer.byteLength(firstChunk + secondChunk, "utf8") });
      await expect(context.sandbox.readFile("large.txt")).resolves.toBe(firstChunk + secondChunk);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("file_write append over what is already at the path", () => {
    const append = async (existing: Buffer | undefined, fileMode?: number) => {
      const root = await mkdtemp(path.join(tmpdir(), "omega-filewrite-append-"));
      const file = path.join(root, "a.txt");
      try {
        if (existing !== undefined) await writeFile(file, existing);
        if (fileMode !== undefined) await chmod(file, fileMode);
        const result = await registerCorePersonalTools().execute(
          "file_write",
          { path: "a.txt", content: "next\n", mode: "append" },
          toolContext(new LocalSandbox(root))
        );
        if (fileMode !== undefined) await chmod(file, 0o600);
        return { content: result.content as Record<string, unknown>, bytes: await readFile(file) };
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    };

    it.each([
      ["Latin-1", Buffer.from("caf\u00e9\n", "latin1")],
      ["UTF-16 with a byte order mark", Buffer.from("\ufeffone\n", "utf16le")],
      ["a character cut in half at the end", Buffer.from("caf\u00e9", "utf8").subarray(0, -1)]
    ])("refuses %s and leaves every byte", async (_name, existing) => {
      const { content, bytes } = await append(existing);
      expect(content.ok).toBe(false);
      expect(content.error).toContain("cannot append to a.txt because it is not UTF-8 text");
      expect(bytes.equals(existing)).toBe(true);
    });

    it.skipIf(process.getuid?.() === 0)("refuses a file it cannot read and leaves every byte", async () => {
      const existing = Buffer.from("one\n");
      const { content, bytes } = await append(existing, 0o200);
      expect(content.ok).toBe(false);
      expect(content.error).not.toContain("overwrite");
      expect(bytes.equals(existing)).toBe(true);
    });

    it.each([
      ["a path outside the workspace", "../outside.txt", "escapes"],
      ["a folder", "sub", "directory"]
    ])("gives the reason for %s", async (_name, target, reason) => {
      const root = await mkdtemp(path.join(tmpdir(), "omega-filewrite-append-"));
      try {
        await mkdir(path.join(root, "sub"));
        const { content } = await registerCorePersonalTools().execute("file_write", { path: target, content: "next\n", mode: "append" }, toolContext(new LocalSandbox(root)));
        const { ok, error } = content as { ok: boolean; error: string };
        expect(ok).toBe(false);
        expect(error).toMatch(new RegExp(`^file_write: cannot append to ${target.replaceAll(".", "\\.")} because .*${reason}`, "u"));
        expect(error).not.toMatch(/omit mode|overwrite/u);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    // A sandbox on another machine: its reads can fail for a moment, or give only text.
    const remoteAppend = async (reads: Partial<Pick<Sandbox, "readFile" | "readFileBytes">>) => {
      const written: string[] = [];
      const sandbox = {
        mode: "custom",
        readFile: async () => { throw new Error("not used"); },
        writeFile: async (_path: string, content: string) => { written.push(content); },
        ...reads
      } as unknown as Sandbox;
      const result = await registerCorePersonalTools().execute("file_write", { path: "a.txt", content: "next\n", mode: "append" }, toolContext(sandbox));
      return { content: result.content as Record<string, unknown>, written };
    };
    const fails = (message: string, code?: string) => async () => { throw Object.assign(new Error(message), code === undefined ? {} : { code }); };

    it.each([
      ["a server error", "File download failed with HTTP 503"],
      ["a rate limit", "File download failed with HTTP 429"],
      ["a network failure", "fetch failed"],
      ["a policy refusal", "Sandbox anti-leak policy forbids read of protected path: a.txt"]
    ])("writes nothing when %s hides what is there, and says which", async (_name, failure) => {
      const { content, written } = await remoteAppend({ readFileBytes: fails(failure) });
      expect(content.ok).toBe(false);
      expect(content.error).toBe(`file_write: cannot append to a.txt because it could not be read first: ${failure}. Nothing was written.`);
      expect(written).toEqual([]);
    });

    it.each([
      ["ENOENT", fails("gone", "ENOENT")],
      ["the hosted sandbox's words", fails("No such file in the workspace: a.txt")]
    ])("creates the file when the read finds nothing there (%s)", async (_name, readFileBytes) => {
      expect((await remoteAppend({ readFileBytes })).written).toEqual(["next\n"]);
    });

    it.each([
      ["has no byte reads", undefined],
      ["says it has none", fails("This remote sandbox does not support readFileBytes")]
    ])("judges the text of a sandbox that %s", async (_name, readFileBytes) => {
      const bytes = readFileBytes === undefined ? {} : { readFileBytes };
      const damaged = await remoteAppend({ ...bytes, readFile: async () => "caf\ufffd\n" });
      expect(damaged.content.error).toContain("it is not UTF-8 text");
      expect(damaged.written).toEqual([]);
      expect((await remoteAppend({ ...bytes, readFile: async () => "caf\u00e9\n" })).written).toEqual(["caf\u00e9\nnext\n"]);
    });

    it.each([
      ["UTF-8 with a byte order mark", Buffer.from("\ufeffcaf\u00e9\n", "utf8")],
      ["text with CRLF, a NUL and no line end", Buffer.from("one\r\n\u0000two", "utf8")],
      ["an empty file", Buffer.alloc(0)],
      ["no file", undefined]
    ])("adds to %s and keeps what was there", async (_name, existing) => {
      const { content, bytes } = await append(existing);
      expect(content).toMatchObject({ mode: "append", totalBytes: bytes.byteLength });
      expect(bytes.equals(Buffer.concat([existing ?? Buffer.alloc(0), Buffer.from("next\n")]))).toBe(true);
    });
  });

  it("withholds view_image unless the active transport explicitly opts in", () => {
    const registry = registerCorePersonalTools();
    expect(registry.get("view_image")).toBeUndefined();
  });

  it("extracts a local PDF through the hardened parser with physical-page pagination", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-extract-pdf-"));
    try {
      const registry = registerCorePersonalTools();
      const context = toolContext(new LocalSandbox(root));
      const pdf = buildPdf([
        "Kestrel Logistics is contracted at 64200 USD annually.",
        "Northwind Freight renews on 2027-01-05.",
        "Vega Cluster Ops has a verified final page marker."
      ]);
      await writeFile(path.join(root, "agreement.pdf"), pdf);

      const schema = registry.schemas(["extract_pdf"])[0]!;
      expect(schema.metadata?.annotations).toMatchObject({
        readOnly: true,
        approval: { mode: "never" }
      });

      // file_read gives the same text, page-marked, in its line window.
      const fileRead = await registry.execute("file_read", { path: "agreement.pdf" }, context);
      expect(fileRead.content).toMatchObject({
        path: "agreement.pdf",
        format: "PDF document",
        content: [
          "[page 1 of 3]",
          "Kestrel Logistics is contracted at 64200 USD annually.",
          "[page 2 of 3]",
          "Northwind Freight renews on 2027-01-05.",
          "[page 3 of 3]",
          "Vega Cluster Ops has a verified final page marker.",
          ""
        ].join("\n"),
        totalLines: 6,
        truncated: false
      });
      expect(fileRead.content).not.toHaveProperty("binary");
      const lastPage = await registry.execute("file_read", { path: "agreement.pdf", offset: 5 }, context);
      expect((lastPage.content as JsonObject).content).toBe("[page 3 of 3]\nVega Cluster Ops has a verified final page marker.\n");

      const first = await registry.execute(
        "extract_pdf",
        { path: "agreement.pdf", maxPages: 1, maxChars: 2_000 },
        context
      );
      expect(first.ok).toBe(true);
      expect(first.content).toMatchObject({
        path: "agreement.pdf",
        startPage: 1,
        endPage: 1,
        totalPages: 3,
        extractedPages: 3,
        returnedChars: "Kestrel Logistics is contracted at 64200 USD annually.".length,
        truncated: true,
        nextPage: 2,
        nextPageOffset: 0,
        pages: [expect.objectContaining({
          page: 1,
          text: expect.stringContaining("64200 USD"),
          truncated: false
        })]
      });
      expect(JSON.stringify(first.content)).not.toMatch(/shell|pdftotext/iu);

      const rest = await registry.execute(
        "extract_pdf",
        { path: "agreement.pdf", page: 2, maxPages: 2, maxChars: 2_000 },
        context
      );
      expect(rest.content).toMatchObject({
        startPage: 2,
        endPage: 3,
        totalPages: 3,
        truncated: false,
        pages: [
          expect.objectContaining({ page: 2, text: expect.stringContaining("Northwind Freight") }),
          expect.objectContaining({ page: 3, text: expect.stringContaining("final page marker") })
        ]
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("OCRs image-only PDF pages with the configured vision model and reports its usage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-extract-pdf-ocr-"));
    try {
      const requests: ModelRequest[] = [];
      const visionModel: ModelProvider = {
        id: "test-pdf-vision",
        supports: ["text", "file"],
        async generate(request) {
          requests.push(request);
          return {
            content: JSON.stringify({ pages: [
              { page: 1, text: "Scanned contract page" },
              { page: 2, text: "Text layer page" }
            ] }),
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.0012 }
          };
        }
      };
      const registry = registerCorePersonalTools(undefined, { pdfVisionModel: visionModel });
      const context = toolContext(new LocalSandbox(root));
      await writeFile(path.join(root, "scan.pdf"), buildPdf(["", "Text layer page"]));

      const result = await registry.execute("extract_pdf", { path: "scan.pdf" }, context);
      expect(result.ok).toBe(true);
      expect(result.content).toMatchObject({
        parser: "vision-ocr",
        ocrModel: "test-pdf-vision",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.0012 },
        totalPages: 2,
        pages: [
          expect.objectContaining({ page: 1, text: "Scanned contract page" }),
          expect.objectContaining({ page: 2, text: "Text layer page" })
        ]
      });
      expect(requests).toHaveLength(1);
      const content = requests[0]!.messages[0]!.content as { type: string; mimeType?: string }[];
      expect(content[1]).toMatchObject({ type: "file", mimeType: "application/pdf" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a mixed PDF's text pages when OCR is unavailable or unsupported", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-extract-pdf-mixed-"));
    try {
      await writeFile(path.join(root, "signed.pdf"), buildPdf(["Contract terms page", ""]));
      const textOnly: ModelProvider = {
        id: "test-text-only",
        supports: ["text"],
        async generate() {
          throw new Error("must not be called");
        }
      };
      for (const options of [{}, { pdfVisionModel: textOnly }]) {
        const registry = registerCorePersonalTools(undefined, options);
        const result = await registry.execute("extract_pdf", { path: "signed.pdf" }, toolContext(new LocalSandbox(root)));
        expect(result.ok).toBe(true);
        expect(result.content).toMatchObject({
          totalPages: 2,
          extractedPages: 1,
          pages: [expect.objectContaining({ page: 1, text: "Contract terms page" })],
          dropped: [expect.objectContaining({ page: 2, reason: expect.stringContaining("needs OCR") })]
        });
        expect(result.content).not.toHaveProperty("parser");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("explains how to enable OCR when a scanned PDF has no vision model", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-extract-pdf-no-ocr-"));
    try {
      const registry = registerCorePersonalTools();
      const context = toolContext(new LocalSandbox(root));
      await writeFile(path.join(root, "scan.pdf"), buildPdf([""]));

      const result = await registry.execute("extract_pdf", { path: "scan.pdf" }, context);
      expect(result.content).toMatchObject({
        ok: false,
        ocrRequired: true,
        error: expect.stringContaining("Configure pdfVisionModel")
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("bounds one long PDF page and exposes a lossless character-offset continuation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-extract-pdf-window-"));
    try {
      const registry = registerCorePersonalTools();
      const context = toolContext(new LocalSandbox(root));
      const pageText = `begin-${"dense evidence ".repeat(80)}-end`;
      await writeFile(path.join(root, "dense.pdf"), buildPdf([pageText]));

      const first = await registry.execute(
        "extract_pdf",
        { path: "dense.pdf", maxChars: 80 },
        context
      );
      const firstContent = first.content as JsonObject;
      const firstPages = firstContent.pages as JsonObject[];
      expect(String(firstPages[0]?.text)).toBe(pageText.slice(0, 80));
      expect(firstContent).toMatchObject({
        returnedChars: 80,
        maxChars: 80,
        truncated: true,
        nextPage: 1,
        nextPageOffset: 80,
        notice: expect.stringContaining("page=1, pageOffset=80")
      });
      expect(String(firstContent.notice)).not.toMatch(/shell|sed|pdftotext/iu);

      const second = await registry.execute(
        "extract_pdf",
        { path: "dense.pdf", page: 1, pageOffset: 80, maxChars: 80 },
        context
      );
      const secondPages = (second.content as JsonObject).pages as JsonObject[];
      expect(String(secondPages[0]?.text)).toBe(pageText.slice(80, 160));
      expect(JSON.stringify(firstPages).length).toBeLessThan(500);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses max+1 bounded byte reads and rejects oversized file_read/PDF sources before full loading", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-bounded-local-read-"));
    try {
      const oversizedPath = path.join(root, "oversized.pdf");
      await writeFile(oversizedPath, "%PDF-1.4\n");
      await truncate(oversizedPath, Math.max(FILE_READ_MAX_BYTES, EXTRACT_PDF_MAX_BYTES, XLSX_MAX_SOURCE_BYTES) + 1);
      const oversizedSpreadsheetPath = path.join(root, "oversized.xlsx");
      await writeFile(oversizedSpreadsheetPath, "PK\u0003\u0004");
      await truncate(oversizedSpreadsheetPath, XLSX_MAX_SOURCE_BYTES + 1);
      const sandbox = new RecordingReadSandbox(root);
      const registry = registerCorePersonalTools();
      const context = toolContext(sandbox);

      // A .pdf name gets the PDF source bound, not the text bound.
      const fileRead = await registry.execute("file_read", { path: "oversized.pdf" }, context);
      expect(sandbox.maxBytesSeen.at(-1)).toBe(EXTRACT_PDF_MAX_BYTES + 1);
      expect(fileRead.content).toMatchObject({
        ok: false,
        tooLarge: true,
        maxBytes: EXTRACT_PDF_MAX_BYTES,
        sizeAtLeast: EXTRACT_PDF_MAX_BYTES + 1
      });

      const pdfRead = await registry.execute("extract_pdf", { path: "oversized.pdf" }, context);
      expect(sandbox.maxBytesSeen.at(-1)).toBe(EXTRACT_PDF_MAX_BYTES + 1);
      expect(pdfRead.content).toMatchObject({
        ok: false,
        tooLarge: true,
        maxBytes: EXTRACT_PDF_MAX_BYTES,
        sizeAtLeast: EXTRACT_PDF_MAX_BYTES + 1
      });

      const spreadsheetRead = await registry.execute(
        "extract_spreadsheet",
        { path: "oversized.xlsx" },
        context
      );
      expect(sandbox.maxBytesSeen.at(-1)).toBe(XLSX_MAX_SOURCE_BYTES + 1);
      expect(spreadsheetRead.content).toMatchObject({
        ok: false,
        tooLarge: true,
        maxBytes: XLSX_MAX_SOURCE_BYTES,
        sizeAtLeast: XLSX_MAX_SOURCE_BYTES + 1
      });
      expect(sandbox.unboundedStringReads).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads XLSX as text in file_read and exposes bounded row/character continuation in extract_spreadsheet", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-spreadsheet-tool-"));
    try {
      const workbook = sheetToXlsx({
        version: "omega-sheet-spec/v1",
        title: "Tool fixture",
        sheets: [{
          name: "Facts",
          columns: [{ header: "Name", type: "text" }, { header: "Value", type: "number" }],
          rows: [["alpha", 42], ["beta", 7]]
        }]
      });
      await writeFile(path.join(root, "facts.xlsx"), workbook);
      const registry = registerCorePersonalTools();
      const schema = registry.schemas(["extract_spreadsheet"])[0]!;
      expect(schema.metadata?.annotations).toMatchObject({ readOnly: true, approval: { mode: "never" } });
      const context = toolContext(new LocalSandbox(root));

      const asText = await registry.execute("file_read", { path: "facts.xlsx" }, context);
      expect(asText.content).toMatchObject({
        format: "XLSX spreadsheet",
        content: "[sheet 1 of 1: Facts]\nrow\tA\tB\n1\tName\tValue\n2\talpha\t42\n3\tbeta\t7\n"
      });

      const first = await registry.execute(
        "extract_spreadsheet",
        { path: "facts.xlsx", sheet: "Facts", row: 1, maxRows: 1, maxChars: 8 },
        context
      );
      expect(first.ok).toBe(true);
      expect(first.content).toMatchObject({
        selectedSheet: { index: 1, name: "Facts", supported: true },
        returnedChars: 8,
        truncated: true,
        nextSheetIndex: 1,
        nextRow: 1,
        nextRowOffset: 8
      });
      const firstRows = (first.content as JsonObject).rows as JsonObject[];
      expect(String(firstRows[0]?.text)).toBe("values\tN");

      const second = await registry.execute(
        "extract_spreadsheet",
        { path: "facts.xlsx", sheet: "", sheetIndex: 1, row: 1, rowOffset: 8, maxRows: 1, maxChars: 100 },
        context
      );
      expect(second.ok).toBe(true);
      expect(String((((second.content as JsonObject).rows as JsonObject[])[0]?.text))).toContain("ame");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("attaches supported image bytes and fails safely for missing, non-image, and oversized files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-view-image-"));
    try {
      const registry = registerCorePersonalTools(undefined, { enableViewImage: true });
      const context = toolContext(new LocalSandbox(root));
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      );
      await writeFile(path.join(root, "pixel.png"), png);
      const staticGif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
      const gifHeaderAndTable = [
        0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
        0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
        0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
      ];
      const gifFrame = [
        0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
        0x02, 0x01, 0x4c, 0x00,
      ];
      const animatedGif = Buffer.from([...gifHeaderAndTable, ...gifFrame, ...gifFrame, 0x3b]);
      await writeFile(path.join(root, "still.gif"), staticGif);
      await writeFile(path.join(root, "animated.gif"), animatedGif);

      const schema = registry.schemas(["view_image"])[0]!;
      expect((schema.inputSchema.properties as Record<string, JsonObject>).detail).toEqual({
        type: "string",
        enum: ["original", "auto", "high", "low"],
        description: expect.stringContaining("dense text")
      });
      expect(schema.metadata?.annotations).toMatchObject({
        readOnly: true,
        resultMedia: ["image"],
        approval: { mode: "never" }
      });
      const attached = await registry.execute("view_image", { path: "pixel.png" }, context);
      expect(attached.ok).toBe(true);
      expect(attached.content).toMatchObject({
        path: "pixel.png",
        attached: true,
        bytes: png.byteLength,
        mimeType: "image/png",
        requestedDetail: "original"
      });
      expect(attached.media).toEqual([{
        type: "image",
        data: png.toString("base64"),
        mimeType: "image/png",
        imageDetail: "original"
      }]);

      const cheaper = await registry.execute("view_image", { path: "pixel.png", detail: "high" }, context);
      expect(cheaper.content).toMatchObject({ requestedDetail: "high" });
      expect(cheaper.media).toEqual([expect.objectContaining({ imageDetail: "high" })]);

      const stillGif = await registry.execute("view_image", { path: "still.gif" }, context);
      expect(stillGif).toMatchObject({ ok: true, content: { mimeType: "image/gif" } });
      const rejectedAnimation = await registry.execute("view_image", { path: "animated.gif" }, context);
      expect(rejectedAnimation.ok).toBe(false);
      expect(rejectedAnimation.error).toContain("animated or malformed GIFs are not supported");
      expect(rejectedAnimation.media).toBeUndefined();

      const invalidDetail = await registry.execute("view_image", { path: "pixel.png", detail: "maximum" }, context);
      expect(invalidDetail.ok).toBe(false);
      expect(invalidDetail.error).toContain("Expected detail to be one of");
      expect(invalidDetail.media).toBeUndefined();

      const budgetRejected = await registry.execute("view_image", { path: "pixel.png" }, context, {
        mediaAdmission: createToolMediaAdmissionBudget({ maxParts: 0, maxEncodedBytes: 0 })
      });
      expect(budgetRejected).toMatchObject({
        ok: false,
        metadata: { mediaAdmissionRejected: true, omittedMediaParts: 1 }
      });
      expect(budgetRejected.error).toContain("Tool media budget exceeded for this run");
      expect(budgetRejected.media).toBeUndefined();

      const missing = await registry.execute("view_image", { path: "missing.png" }, context);
      expect(missing.ok).toBe(false);
      expect(missing.error).toContain("file not found or unreadable");

      await context.sandbox.writeFile("notes.txt", "not pixels");
      const nonImage = await registry.execute("view_image", { path: "notes.txt" }, context);
      expect(nonImage.ok).toBe(false);
      expect(nonImage.error).toContain("not a supported");
      expect(nonImage.media).toBeUndefined();

      await writeFile(path.join(root, "huge.png"), Buffer.alloc(VIEW_IMAGE_MAX_BYTES + 1));
      const oversized = await registry.execute("view_image", { path: "huge.png" }, context);
      expect(oversized.ok).toBe(false);
      expect(oversized.error).toContain(`${VIEW_IMAGE_MAX_BYTES}-byte attachment cap`);
      expect(oversized.media).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps file_read output compatible by default and documents opt-in line citations", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-fileread-default-"));
    try {
      const registry = registerCorePersonalTools();
      const schema = registry.schemas(["file_read"])[0]!;
      const properties = schema.inputSchema.properties as Record<string, JsonObject>;
      expect(properties.lineNumbers).toMatchObject({
        type: "boolean",
        description: expect.stringContaining("path:line")
      });

      const context = toolContext(new LocalSandbox(root));
      const content = "first\r\nsecond\n";
      await context.sandbox.writeFile("source.txt", content);
      // A whole small file still comes back BYTE-IDENTICAL — CRLF intact, final newline intact —
      // so a read → write round trip cannot silently reshape a file. Paging metadata is additive.
      const expected = {
        path: "source.txt",
        content,
        startLine: 1,
        endLine: 2,
        totalLines: 2,
        truncated: false,
        evidence: {
          path: "source.txt",
          contentPreview: content,
          contentBytes: Buffer.byteLength(content, "utf8"),
          lines: "1-2 of 2"
        }
      };

      const plain = (await registry.execute("file_read", { path: "source.txt" }, context)).content as JsonObject;
      expect(plain).toEqual(expected);
      expect(plain.nextOffset).toBeUndefined();
      expect((await registry.execute("file_read", { path: "source.txt", lineNumbers: false }, context)).content).toEqual(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("tells the model one call reads a file whole, and a call with no offset or limit does", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-fileread-whole-"));
    try {
      const registry = registerCorePersonalTools();
      const schema = registry.schemas(["file_read"])[0]!;
      expect(schema.description).toContain("one call returns the whole file up to 2000 lines and 40000 characters");
      expect(schema.description).toContain("continue from nextOffset");
      expect((schema.inputSchema.properties as Record<string, JsonObject>).limit?.description).toContain("Omit it to read the whole file");

      // A 1,000-line, ~30k-character document: the description promises it in one call, so it must come back whole.
      const context = toolContext(new LocalSandbox(root));
      const clauses = (n: number) => Array.from({ length: n }, (_, i) => `clause ${i + 1}: the parties agree`).join("\n");
      await context.sandbox.writeFile("agreement.txt", clauses(1_000));
      const read = (await registry.execute("file_read", { path: "agreement.txt" }, context)).content as JsonObject;
      expect(read).toMatchObject({ content: clauses(1_000), startLine: 1, endLine: 1_000, totalLines: 1_000, truncated: false });
      expect(read.nextOffset).toBeUndefined();
      // Past the 40,000-character window (1,500 lines, ~45k), it is cut at a line boundary and says where to go on.
      await context.sandbox.writeFile("long.txt", clauses(1_500));
      const cut = (await registry.execute("file_read", { path: "long.txt" }, context)).content as JsonObject;
      expect(cut).toMatchObject({ startLine: 1, totalLines: 1_500, truncated: true });
      expect(cut.nextOffset).toBe((cut.endLine as number) + 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("numbers source lines without inventing a line after a final newline", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-fileread-lines-"));
    try {
      const registry = registerCorePersonalTools();
      const context = toolContext(new LocalSandbox(root));
      await context.sandbox.writeFile("source.txt", "alpha\n\nbeta\n");
      await context.sandbox.writeFile("empty.txt", "");

      const numbered = await registry.execute("file_read", { path: "source.txt", lineNumbers: true }, context);
      expect(numbered.content).toMatchObject({
        path: "source.txt",
        content: "1: alpha\n2: \n3: beta\n",
        evidence: expect.objectContaining({
          contentPreview: "1: alpha\n2: \n3: beta\n",
          lineNumbers: { enabled: true, totalLines: 3 }
        })
      });

      const empty = await registry.execute("file_read", { path: "empty.txt", lineNumbers: true }, context);
      expect(empty.content).toMatchObject({
        content: "",
        evidence: expect.objectContaining({
          contentPreview: "",
          lineNumbers: { enabled: true, totalLines: 0 }
        })
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies file_read maxChars after line numbers are rendered, cutting on a line boundary and saying how to continue", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-fileread-truncate-"));
    try {
      const registry = registerCorePersonalTools();
      const context = toolContext(new LocalSandbox(root));
      await context.sandbox.writeFile("source.txt", "alpha\nbeta\ngamma\n");

      const read = await registry.execute(
        "file_read",
        { path: "source.txt", lineNumbers: true, maxChars: 16 },
        context
      );
      // The budget is still applied to the RENDERED (numbered) text — but the cut now lands on a
      // line boundary and carries the offset to resume from, instead of slicing mid-line and
      // leaving the remaining 10 characters unreachable.
      expect(read.content).toMatchObject({
        content: "1: alpha\n2: beta",
        truncated: true,
        startLine: 1,
        endLine: 2,
        totalLines: 3,
        nextOffset: 3,
        notice: expect.stringContaining("Use offset=3 to continue."),
        evidence: expect.objectContaining({
          contentPreview: "1: alpha\n2: beta",
          lineNumbers: { enabled: true, totalLines: 3 }
        })
      });

      const rest = await registry.execute("file_read", { path: "source.txt", lineNumbers: true, offset: 3 }, context);
      expect(rest.content).toMatchObject({ content: "3: gamma\n", truncated: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("UI-G5: file_write emits evidence.diff (added on create, edit on overwrite) so the TUI shows a diff card", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-filewrite-diff-"));
    try {
      const registry = registerCorePersonalTools();
      const context = toolContext(new LocalSandbox(root));

      // create a new file → an ADDED diff (vs /dev/null)
      const created = await registry.execute("file_write", { path: "x.ts", content: "line1\nline2\n" }, context);
      expect(created.ok).toBe(true);
      const createdDiff = (created.content as { evidence?: { diff?: string } }).evidence?.diff ?? "";
      expect(createdDiff).toContain("new file mode 100644");
      expect(createdDiff).toContain("+line1");
      expect(createdDiff).toContain("@@ -0,0");

      // overwrite with a change → an EDIT diff with the ± lines
      const edited = await registry.execute("file_write", { path: "x.ts", content: "line1\nLINE2\n" }, context);
      expect(edited.ok).toBe(true);
      const editedDiff = (edited.content as { evidence?: { diff?: string } }).evidence?.diff ?? "";
      expect(editedDiff).toContain("--- a/x.ts");
      expect(editedDiff).toContain("+++ b/x.ts");
      expect(editedDiff).toContain("-line2");
      expect(editedDiff).toContain("+LINE2");

      // writing identical content → no diff field (nothing changed)
      const noop = await registry.execute("file_write", { path: "x.ts", content: "line1\nLINE2\n" }, context);
      expect((noop.content as { evidence?: { diff?: string } }).evidence?.diff).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function toolContext(sandbox: LocalSandbox): ToolExecutionContext {
  return {
    runId: "run_personal_tools",
    traceId: "trace_personal_tools",
    agent,
    sessionId: "session_personal_tools",
    sandbox,
    remember: async (record) =>
      ({
        id: "memory_personal_tools",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...record
      }) as MemoryRecord,
    learn: async (_signal: LearningSignal): Promise<LearningItem | undefined> => undefined
  };
}

const agent: AgentSpec = {
  id: "agent_personal_tools",
  name: "Personal Tools Test",
  instructions: "Use tools safely.",
  model: "test",
  sandbox: { mode: "local" }
};

class RecordingReadSandbox extends LocalSandbox {
  readonly maxBytesSeen: Array<number | undefined> = [];
  unboundedStringReads = 0;

  override async readFileBytes(filePath: string, maxBytes?: number): Promise<Uint8Array> {
    this.maxBytesSeen.push(maxBytes);
    return super.readFileBytes(filePath, maxBytes);
  }

  override async readFile(filePath: string): Promise<string> {
    this.unboundedStringReads += 1;
    return super.readFile(filePath);
  }
}

const pdfEncoder = new TextEncoder();

/** Minimal valid PDF fixture with one uncompressed text stream per physical page. */
function buildPdf(pages: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  const fontRef = 3 + pages.length * 2;
  objects.push("<</Type/Catalog/Pages 2 0 R>>");
  objects.push(
    `<</Type/Pages/Kids[${kids}]/Count ${pages.length}/Resources<</Font<</F1 ${fontRef} 0 R>>>>>>`
  );
  pages.forEach((text, index) => {
    const contentRef = 4 + index * 2;
    objects.push(`<</Type/Page/Parent 2 0 R/Contents ${contentRef} 0 R>>`);
    const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/([()\\])/g, "\\$1")}) Tj ET`;
    objects.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  let pdf = "%PDF-1.4\n";
  objects.forEach((body, index) => {
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  pdf += `trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return pdfEncoder.encode(pdf);
}
