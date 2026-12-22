import { expect, it, vi } from "vitest";
import { ToolRegistry, type ToolDefinition } from "@omega/core";
import { chatForgeNameRefusal } from "./chat-forge-name-guard.js";

function definition(name: string): ToolDefinition {
  return { name: name as ToolDefinition["name"], description: "fixture", inputSchema: { type: "object" }, execute: async () => null };
}
function fixture() {
  const registry = new ToolRegistry();
  const own = definition("send_notes");
  const engine = {
    forgesUsed: 7,
    getRegisteredTool: (name: string) => name === own.name ? own : undefined,
    hasStoredTool: vi.fn(() => false)
  };
  return { registry, own, engine };
}

it("looks up late-registered names and normalizes the capability before refusing", () => {
  const { registry, engine } = fixture();
  expect(chatForgeNameRefusal(engine, registry, "FILE READ")).toBeUndefined();
  registry.register(definition("file_read"));
  expect(chatForgeNameRefusal(engine, registry, " FILE READ ")).toEqual({
    adopted: false, result: { abandonedReason: "name-taken", tool: "file_read" }, forgesUsed: 7,
    reason: 'name taken by another tool, "file_read"; forge it under another capability name',
    refused: "name-taken", toolName: "file_read" // the typed reason and the name, as core reports them
  });
  expect(engine.forgesUsed).toBe(7);
});

it("a same-name copy is foreign, even when the forge also stores that name", () => {
  const { registry, own, engine } = fixture();
  registry.register({ ...own });
  engine.hasStoredTool.mockReturnValue(true);
  expect(chatForgeNameRefusal(engine, registry, own.name)).toMatchObject({
    adopted: false, result: { abandonedReason: "name-taken", tool: "send_notes" },
    reason: 'name taken by another tool, "send_notes"; forge it under another capability name'
  });
  expect(engine.hasStoredTool).not.toHaveBeenCalled();
});

it("the actual held tool gets core's already-available answer, not a foreign-name refusal", () => {
  const { registry, own, engine } = fixture();
  registry.register(own);
  expect(chatForgeNameRefusal(engine, registry, own.name)).toEqual({
    adopted: false, result: { abandonedReason: "already-available", tool: "send_notes" }, forgesUsed: 7,
    reason: "already available: send_notes; call it",
    refused: "already-available", toolName: "send_notes"
  });
});

it.each(["send_notes", "retired_notes"])("keeps the reviewed stored-name refusal for %s", (name) => {
  const { registry, engine } = fixture();
  engine.hasStoredTool.mockReturnValue(true);
  expect(chatForgeNameRefusal(engine, registry, name)).toEqual({
    adopted: false, result: { refused: "stored-tool" }, forgesUsed: 7,
    reason: "A stored tool already has that name. Use improve_tool for repairs, or choose a new name.",
    refused: "already-available", toolName: name
  });
});

it("leaves empty and reserved names to the engine, and permits a free name", () => {
  const { registry, engine } = fixture();
  registry.register(definition("file_write"));
  for (const name of ["", " ", "!!!", "file_write", "browser_open", "new_tool"]) { // "!!!": no usable name, core refuses it (empty-name)
    expect(chatForgeNameRefusal(engine, registry, name)).toBeUndefined();
  }
});
