import { beforeEach, describe, expect, it, vi } from "vitest";
import { extractDocumentText } from "./document-text.js";
import { documentFileReadResult } from "./file-read-document.js";
import { docxPackage, paragraph } from "./office-package.fixture.js";

vi.mock("./document-text.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./document-text.js")>();
  return { ...actual, extractDocumentText: vi.fn(actual.extractDocumentText) };
});

const actual = await vi.importActual<typeof import("./document-text.js")>("./document-text.js");
const extract = vi.mocked(extractDocumentText);
const request = { maxChars: 40_000, lineNumbers: true };
const docx = (text: string): Uint8Array => docxPackage({ body: paragraph(text) });
const bigText = (chars: number): string =>
  `${"x".repeat(999)}\n`.repeat(Math.ceil(chars / 1_000)).slice(0, chars);

describe("documentFileReadResult extraction cache", () => {
  beforeEach(() => {
    extract.mockClear();
  });

  it("extracts a document once across repeated reads of the same bytes and returns the same result", () => {
    const bytes = docx(Array.from({ length: 50 }, (_, i) => `line ${i}`).join(" "));
    const first = documentFileReadResult("/docs/hit.docx", bytes, request);
    const again = documentFileReadResult("/docs/hit.docx", bytes, request);
    const copy = documentFileReadResult("/docs/hit.docx", new Uint8Array(bytes), request);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(again).toEqual(first);
    expect(copy).toEqual(first);
    expect(first.content).toContain("line 49");
  });

  it("extracts again when the file's bytes change, even at the same size and path", () => {
    const before = docx("revision one");
    const after = docx("revision two");
    expect(after.byteLength).toBe(before.byteLength);
    expect(documentFileReadResult("/docs/changed.docx", before, request).content).toContain(
      "revision one",
    );
    expect(documentFileReadResult("/docs/changed.docx", after, request).content).toContain(
      "revision two",
    );
    expect(documentFileReadResult("/docs/moved.docx", after, request).path).toBe(
      "/docs/moved.docx",
    );
    expect(extract).toHaveBeenCalledTimes(3);
  });

  it("does not keep a failed extraction", () => {
    const bytes = new TextEncoder().encode("not a zip at all");
    const first = documentFileReadResult("/docs/broken.docx", bytes, request);
    const again = documentFileReadResult("/docs/broken.docx", bytes, request);
    expect(first.ok).toBe(false);
    expect(again).toEqual(first);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("keeps at most eight documents, dropping the least recently used", () => {
    const docs = Array.from({ length: 9 }, (_, i) => docx(`bounded document ${i}`));
    docs.forEach((bytes, i) => documentFileReadResult(`/docs/bound-${i}.docx`, bytes, request));
    expect(extract).toHaveBeenCalledTimes(9);
    documentFileReadResult("/docs/bound-8.docx", docs[8]!, request);
    documentFileReadResult("/docs/bound-1.docx", docs[1]!, request);
    expect(extract).toHaveBeenCalledTimes(9);
    documentFileReadResult("/docs/bound-0.docx", docs[0]!, request);
    expect(extract).toHaveBeenCalledTimes(10);
    documentFileReadResult("/docs/bound-1.docx", docs[1]!, request);
    expect(extract).toHaveBeenCalledTimes(10);
    documentFileReadResult("/docs/bound-2.docx", docs[2]!, request);
    expect(extract).toHaveBeenCalledTimes(11);
  });

  it("bounds the kept text by characters and never keeps a text over the budget", () => {
    extract.mockImplementation((_bytes, filePath) => ({
      format: "DOCX document",
      text: bigText(filePath.includes("huge") ? 16_000_001 : 10_000_000),
      warnings: [],
    }));
    try {
      const bytes = docx("stand-in bytes");
      documentFileReadResult("/docs/big-a.docx", bytes, request);
      documentFileReadResult("/docs/big-b.docx", bytes, request);
      documentFileReadResult("/docs/big-b.docx", bytes, request);
      expect(extract).toHaveBeenCalledTimes(2);
      documentFileReadResult("/docs/big-a.docx", bytes, request);
      expect(extract).toHaveBeenCalledTimes(3);
      documentFileReadResult("/docs/huge.docx", bytes, request);
      documentFileReadResult("/docs/huge.docx", bytes, request);
      expect(extract).toHaveBeenCalledTimes(5);
    } finally {
      extract.mockImplementation(actual.extractDocumentText);
    }
  });
});
