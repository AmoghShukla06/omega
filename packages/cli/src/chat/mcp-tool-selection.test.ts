import { describe, expect, it } from "vitest";
import {
  applyMcpToolToggle,
  buildMcpToolChecklist,
  estimateMcpToolSchemaTokens,
  formatMcpServerToolRef,
  formatMcpTokenDelta,
  formatMcpToolSelectionReceipt,
  gradeMcpToolName,
  hasMcpToolSelection,
  isMcpToolSelected,
  MCP_TOOL_NAME_ONLY_SCHEMA_TOKENS,
  mcpToolSelectionTokenDelta,
  parseMcpServerToolRef,
  resetMcpChecklistToRiskDefaults,
  selectionFromMcpChecklist,
  setAllMcpChecklistItems,
  splitMcpToolNameTokens,
  toggleMcpChecklistItem
} from "./mcp-tool-selection.js";

describe("gradeMcpToolName (risk-graded defaults)", () => {
  it("grades read-verb names read-only across snake/kebab/camel case", () => {
    expect(gradeMcpToolName("get_page")).toBe("read-only");
    expect(gradeMcpToolName("list-expenses")).toBe("read-only");
    expect(gradeMcpToolName("searchThreads")).toBe("read-only");
    expect(gradeMcpToolName("fireflies_fetch")).toBe("read-only");
    expect(gradeMcpToolName("whoami")).toBe("read-only");
  });

  it("grades mutating verbs mutating, including core's destructive set verbatim", () => {
    for (const name of ["write_file", "delete_event", "remove_label", "move_pages", "patch_row",
      "edit_page", "upload_assets", "create_issue", "mutate_state", "update_view"]) {
      expect(gradeMcpToolName(name)).toBe("mutating");
    }
    expect(gradeMcpToolName("send_message")).toBe("mutating");
    expect(gradeMcpToolName("execute_report")).toBe("mutating");
  });

  it("a mutating verb wins over a read verb in the same name (get_or_create_page)", () => {
    expect(gradeMcpToolName("get_or_create_page")).toBe("mutating");
    expect(gradeMcpToolName("read_and_delete")).toBe("mutating");
  });

  it("names with neither signal are unknown — never silently pre-checked", () => {
    expect(gradeMcpToolName("echo")).toBe("unknown");
    expect(gradeMcpToolName("lorem_ipsum")).toBe("unknown");
  });

  it("splitMcpToolNameTokens splits camelCase and separators", () => {
    expect(splitMcpToolNameTokens("getPageText")).toEqual(["get", "page", "text"]);
    expect(splitMcpToolNameTokens("browser-take_over.v2")).toEqual(["browser", "take", "over", "v2"]);
  });
});

describe("isMcpToolSelected (the shape the bridge enforces)", () => {
  it("no selection fields → everything bridges", () => {
    expect(isMcpToolSelected({}, "anything")).toBe(true);
  });

  it("disabledTools blocks, case-insensitively", () => {
    expect(isMcpToolSelected({ disabledTools: ["Create-Page"] }, "create-page")).toBe(false);
    expect(isMcpToolSelected({ disabledTools: ["create-page"] }, "get-page")).toBe(true);
  });

  it("enabledTools is a strict allowlist; present-but-empty bridges nothing", () => {
    expect(isMcpToolSelected({ enabledTools: ["get_page"] }, "get_page")).toBe(true);
    expect(isMcpToolSelected({ enabledTools: ["get_page"] }, "create_page")).toBe(false);
    expect(isMcpToolSelected({ enabledTools: [] }, "get_page")).toBe(false);
  });

  it("disabledTools wins over enabledTools", () => {
    expect(isMcpToolSelected({ enabledTools: ["get_page"], disabledTools: ["get_page"] }, "get_page")).toBe(false);
  });

  it("hasMcpToolSelection is true when either field is present (even empty)", () => {
    expect(hasMcpToolSelection({})).toBe(false);
    expect(hasMcpToolSelection({ enabledTools: [] })).toBe(true);
    expect(hasMcpToolSelection({ disabledTools: ["x"] })).toBe(true);
  });
});

describe("buildMcpToolChecklist", () => {
  const names = ["get_page", "create_page", "echo"];

  it("defaults: read-only pre-checked, mutating and unknown off", () => {
    expect(buildMcpToolChecklist(names)).toEqual([
      { tool: "get_page", grade: "read-only", checked: true },
      { tool: "create_page", grade: "mutating", checked: false },
      { tool: "echo", grade: "unknown", checked: false }
    ]);
  });

  it("an existing selection mirrors what the bridge would load (truth over defaults)", () => {
    const items = buildMcpToolChecklist(names, { disabledTools: ["get_page"] });
    expect(items.map((i) => i.checked)).toEqual([false, true, true]);
  });

  it("toggle/all/none/reset behave and never mutate their input", () => {
    const items = buildMcpToolChecklist(names);
    const toggled = toggleMcpChecklistItem(items, 1);
    expect(toggled[1]?.checked).toBe(true);
    expect(items[1]?.checked).toBe(false);
    expect(toggleMcpChecklistItem(items, 99)).toEqual(items); // out of range = no-op
    expect(setAllMcpChecklistItems(items, true).every((i) => i.checked)).toBe(true);
    expect(setAllMcpChecklistItems(items, false).every((i) => !i.checked)).toBe(true);
    const reset = resetMcpChecklistToRiskDefaults(setAllMcpChecklistItems(items, true));
    expect(reset.map((i) => i.checked)).toEqual([true, false, false]);
  });

  it("selectionFromMcpChecklist compacts: all-on → {}, otherwise disabledTools = unchecked (sorted)", () => {
    const allOn = setAllMcpChecklistItems(buildMcpToolChecklist(names), true);
    expect(selectionFromMcpChecklist(allOn)).toEqual({});
    expect(selectionFromMcpChecklist(buildMcpToolChecklist(names))).toEqual({
      disabledTools: ["create_page", "echo"]
    });
  });

  it("selectionFromMcpChecklist keeps an allowlist an allowlist, and keeps configured names the probe missed", () => {
    const allow = { enabledTools: ["get_page", "retired_tool"] };
    expect(selectionFromMcpChecklist(buildMcpToolChecklist(names, allow), allow)).toEqual({
      enabledTools: ["get_page", "retired_tool"]
    });
    const block = { disabledTools: ["retired_tool"] };
    expect(selectionFromMcpChecklist(setAllMcpChecklistItems(buildMcpToolChecklist(names, block), true), block)).toEqual({
      disabledTools: ["retired_tool"]
    });
  });
});

describe("server:tool toggle notation", () => {
  it("parses at the FIRST colon (tool names may contain colons)", () => {
    expect(parseMcpServerToolRef("notion:create-page")).toEqual({ server: "notion", tool: "create-page" });
    expect(parseMcpServerToolRef("srv:ns:tool")).toEqual({ server: "srv", tool: "ns:tool" });
  });

  it("rejects non-refs: no colon, empty server, empty tool", () => {
    expect(parseMcpServerToolRef("notion")).toBeUndefined();
    expect(parseMcpServerToolRef(":tool")).toBeUndefined();
    expect(parseMcpServerToolRef("notion:")).toBeUndefined();
    expect(parseMcpServerToolRef("notion:  ")).toBeUndefined();
  });

  it("formats back to server:tool", () => {
    expect(formatMcpServerToolRef("notion", "create-page")).toBe("notion:create-page");
  });
});

describe("applyMcpToolToggle", () => {
  it("disable adds to disabledTools; enable removes it; empty lists are omitted", () => {
    const off = applyMcpToolToggle({}, "create_page", false);
    expect(off).toEqual({ selection: { disabledTools: ["create_page"] }, changed: true });
    const on = applyMcpToolToggle(off.selection, "Create_Page", true);
    expect(on).toEqual({ selection: {}, changed: true });
  });

  it("is idempotent: toggling to the current state reports changed:false and keeps the slice", () => {
    const selection = { disabledTools: ["create_page"] };
    expect(applyMcpToolToggle(selection, "create_page", false)).toEqual({ selection, changed: false });
    expect(applyMcpToolToggle({}, "get_page", true)).toEqual({ selection: {}, changed: false });
  });

  it("allowlist mode: enable adds to enabledTools, disable removes AND blocks; emptied allowlist is kept", () => {
    const enabled = applyMcpToolToggle({ enabledTools: ["get_page"] }, "list_users", true);
    expect(enabled.selection).toEqual({ enabledTools: ["get_page", "list_users"] });
    const disabled = applyMcpToolToggle({ enabledTools: ["get_page"] }, "get_page", false);
    expect(disabled.selection).toEqual({ enabledTools: [], disabledTools: ["get_page"] });
    expect(isMcpToolSelected(disabled.selection, "anything_else")).toBe(false); // still an allowlist
  });
});

describe("token delta + receipts", () => {
  it("name-only estimates use the documented fallback; real schemas measure chars/4", () => {
    expect(estimateMcpToolSchemaTokens({ name: "get_page" })).toBe(
      Math.ceil("get_page".length / 4) + MCP_TOOL_NAME_ONLY_SCHEMA_TOKENS
    );
    const real = estimateMcpToolSchemaTokens({
      name: "get_page",
      description: "Reads one page",
      inputSchema: { type: "object", properties: { id: { type: "string" } } }
    });
    expect(real).toBe(Math.ceil(JSON.stringify({
      name: "get_page",
      description: "Reads one page",
      inputSchema: { type: "object", properties: { id: { type: "string" } } }
    }).length / 4));
  });

  it("delta = after − before under the supplied per-tool cost", () => {
    const cost = (tool: string): number => (tool === "big" ? 100 : 10);
    expect(mcpToolSelectionTokenDelta(["big", "small"], ["small"], cost)).toBe(-100);
    expect(mcpToolSelectionTokenDelta(["small"], ["small", "big"], cost)).toBe(100);
    expect(mcpToolSelectionTokenDelta(["small"], ["small"], cost)).toBe(0);
  });

  it("formatMcpTokenDelta labels estimates with ~ and signs the direction", () => {
    expect(formatMcpTokenDelta(480)).toBe("~+480 tokens of tool schemas next turn");
    expect(formatMcpTokenDelta(-1234)).toBe("~-1.2k tokens of tool schemas next turn");
    expect(formatMcpTokenDelta(0)).toBe("no change in tool-schema tokens");
  });

  it("the selection receipt shows counts and the token delta of the change", () => {
    expect(formatMcpToolSelectionReceipt({ server: "notion", totalCount: 12, checkedCount: 8, tokenDelta: -480 }))
      .toBe('✓ "notion" tools: 8 of 12 on (4 off) · ~-480 tokens of tool schemas next turn');
    expect(formatMcpToolSelectionReceipt({ server: "notion", totalCount: 12, checkedCount: 12, tokenDelta: 0 }))
      .toBe('✓ "notion" tools: 12 of 12 on · no change in tool-schema tokens');
  });
});
