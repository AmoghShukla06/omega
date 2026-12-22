import { describe, expect, it } from "vitest";
import type { Json } from "../state/json-patch.js";
import { editPatch } from "./fork-words.js";
import { editedOutput, firstEdit, isToolResultOutput, readableEdit } from "./output-form.js";

describe("output-form tool-result handling", () => {
  it("recognizes serialized tool-step results and ignores plain domain objects", () => {
    expect(
      isToolResultOutput({
        id: "call_1",
        name: "lookup_order",
        ok: true,
        content: { status: "shipped" },
      }),
    ).toBe(true);
    expect(
      isToolResultOutput({
        id: "call_2",
        name: "lookup_order",
        ok: false,
        content: null,
        error: "Not found",
      }),
    ).toBe(true);
    expect(isToolResultOutput({ ok: true, content: "ok", route: "fast" })).toBe(false);
    expect(isToolResultOutput({ content: "hello", route: "fast" })).toBe(false);
  });

  it("edits object tool-result content as clean nested fields while preserving the tool-result envelope", () => {
    const stored: Json = {
      id: "call_1",
      name: "lookup_order",
      ok: true,
      content: { status: "shipped", days: 2 },
      metadata: { source: "api" },
    };
    const edit = firstEdit(stored);
    expect(edit.view).toBe("form");
    if (edit.view !== "form") return;
    expect(edit.toolResult).toBe("content");
    expect(edit.fields.map((field) => field.key)).toEqual(["status", "days"]);

    const updated = {
      ...edit,
      fields: edit.fields.map((field) =>
        field.key === "status" ? { ...field, text: "delayed" } : field,
      ),
    };
    const result = editedOutput(updated);
    expect("value" in result).toBe(true);
    if (!("value" in result)) return;
    expect(result.value).toEqual({
      id: "call_1",
      name: "lookup_order",
      ok: true,
      content: { status: "delayed", days: 2 },
      metadata: { source: "api" },
    });
    expect(editPatch("lookup", stored, result.value)).toEqual([
      { nodeId: "lookup", op: "replace", path: "/content/status", value: "delayed" },
    ]);
  });

  it("edits primitive tool-result content with labeled Tool result and Succeeded fields without exposing wrapper metadata", () => {
    const stored: Json = {
      id: "call_2",
      name: "search_docs",
      ok: true,
      content: "Refunds are processed within 5 days.",
      metadata: { source: "docs" },
    };
    const edit = firstEdit(stored);
    expect(edit.view).toBe("form");
    if (edit.view !== "form") return;
    expect(edit.toolResult).toBe("fields");
    expect(edit.fields.map((field) => ({ key: field.key, label: field.label }))).toEqual([
      { key: "ok", label: "Succeeded" },
      { key: "content", label: "Tool result" },
    ]);

    const updated = {
      ...edit,
      fields: edit.fields.map((field) =>
        field.key === "content"
          ? { ...field, text: "Refunds are processed within 2 days." }
          : field,
      ),
    };
    const result = editedOutput(updated);
    expect("value" in result).toBe(true);
    if (!("value" in result)) return;
    expect(result.value).toEqual({
      id: "call_2",
      name: "search_docs",
      ok: true,
      content: "Refunds are processed within 2 days.",
      metadata: { source: "docs" },
    });
    expect(editPatch("search", stored, result.value)).toEqual([
      {
        nodeId: "search",
        op: "replace",
        path: "/content",
        value: "Refunds are processed within 2 days.",
      },
    ]);
  });

  it("handles failed tool results with an Error field and preserves JSON round-trip baseline types", () => {
    const stored: Json = {
      id: "call_3",
      name: "charge_card",
      ok: false,
      content: null,
      error: "Gateway timeout",
      metadata: { attempt: 1 },
    };
    const edit = readableEdit(stored, stored);
    expect(edit?.view).toBe("form");
    if (edit?.view !== "form") return;
    expect(edit.toolResult).toBe("fields");
    expect(edit.fields.map((field) => ({ key: field.key, label: field.label }))).toEqual([
      { key: "ok", label: "Succeeded" },
      { key: "content", label: "Tool result" },
      { key: "error", label: "Error" },
    ]);

    const updated = {
      ...edit,
      fields: edit.fields.map((field) =>
        field.key === "error" ? { ...field, text: "Card declined" } : field,
      ),
    };
    const result = editedOutput(updated);
    expect("value" in result).toBe(true);
    if (!("value" in result)) return;
    expect(result.value).toEqual({
      id: "call_3",
      name: "charge_card",
      ok: false,
      content: null,
      error: "Card declined",
      metadata: { attempt: 1 },
    });
  });
});
