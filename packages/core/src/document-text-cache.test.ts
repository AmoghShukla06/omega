import { describe, expect, it } from "vitest";
import { docxPackage, paragraph } from "./office-package.fixture.js";
import { extractDocumentText } from "./document-text.js";

describe("extractDocumentText cache", () => {
  it("reuses the extraction for identical bytes across paged-read paths", () => {
    const bytes = docxPackage({
      body: paragraph("The same source is read in more than one window."),
      deflate: true,
    });

    const first = extractDocumentText(bytes, "memo.docx");
    const second = extractDocumentText(bytes, "memo-copy.docx");

    expect(second).toBe(first);
    expect(second.text).toBe("The same source is read in more than one window.\n");
  });
});
