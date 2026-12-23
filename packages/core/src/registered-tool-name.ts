/**
 * The name a refusal gives the tool it was raised for (lead ruling 365 (4), PPOLL-DECLARED-c: every refusal names the
 * actual calling tool, never a stale one).
 *
 * A tool is called by the name it is registered under: `OmegaRuntime` looks a model's call up with
 * `this.tools.get(call.name)`, and `createMcpToolServer` with `registry.get(params.name)`. A definition that holds its own
 * `name` is registered under it. One whose `name` only a Proxy's `get` trap answers holds none (`ownField` reads it
 * through its descriptors), yet a `ToolRegistry` keys it under what that trap answered. {@link RegisteredToolMap}, the map
 * a `ToolRegistry` keeps its tools in, and a run's tool scope (tool-scope.ts `scopedTool`) record that name here, so a
 * refusal can still name the tool.
 *
 * {@link refusalToolName} is the definition's own `name` when it is a string, else the one name it is registered under.
 * A definition registered under two names (a trap that answered differently, a definition renamed between two
 * registries) gives none: either could be the caller. So does one a `LiveToolRegistry` has looked up in its source under
 * another name than that one, or under two: such a source (a custom `LiveToolSource`) records no
 * name, so the name another registry recorded may not be the one this call was made by. Internal: no package index
 * exports it.
 */

import { ownField } from "./own-fields.js";
import type { JsonObject, ToolDefinition, ToolName } from "./types.js";

/** What {@link registeredNames} and {@link servedNames} hold for a definition known under more than one name. */
const AMBIGUOUS = null;
/** The name each definition is registered under, or {@link AMBIGUOUS}. Weak, so a definition nothing else holds is freed. */
const registeredNames = new WeakMap<object, string | typeof AMBIGUOUS>();
/** The name a `LiveToolRegistry` looked each definition up under in its source, or {@link AMBIGUOUS}. */
const servedNames = new WeakMap<object, string | typeof AMBIGUOUS>();

/** Records that `tool` is registered (or scoped) under `name`; a second, different name makes it ambiguous. */
export function noteRegisteredToolName(tool: object, name: string): void {
  const known = registeredNames.get(tool);
  if (known === undefined) registeredNames.set(tool, name);
  else if (known !== name) registeredNames.set(tool, AMBIGUOUS);
}

/**
 * Records that a `LiveToolRegistry` looked `tool` up in its source under `name`. That source keeps no record here, so the
 * name only checks the registered one: served under another name, or under two, the definition names no tool
 * ({@link refusalToolName}).
 */
export function noteServedToolName(tool: object, name: string): void {
  const known = servedNames.get(tool);
  if (known === undefined) servedNames.set(tool, name);
  else if (known !== name) servedNames.set(tool, AMBIGUOUS);
}

/** The one name `tool` is registered under, or `undefined` (never registered, or registered under two names). */
export function registeredToolName(tool: object): string | undefined {
  const name = registeredNames.get(tool);
  return typeof name === "string" ? name : undefined;
}

/**
 * The tool a refusal names: `tool`'s own `name` (own-fields.ts `ownField`: a Proxy's through its descriptor) when it is a
 * string, else the one name it is registered under ({@link registeredToolName}), else `undefined`. A definition a
 * `LiveToolRegistry` served under another name than that one, or under two, gives `undefined`: a name another registry
 * recorded is never given for a call its source served under a different name (lead ruling 435 (d); ruling 408 D Q2: no
 * tool rather than a wrong one).
 */
export function refusalToolName(tool: ToolDefinition): string | undefined {
  const name: unknown = ownField(tool, "name");
  if (typeof name !== "string" && servedNames.has(tool) && servedNames.get(tool) !== registeredToolName(tool)) return undefined; // served under another name than it is registered under
  return typeof name === "string" ? name : registeredToolName(tool);
}

/** The map a `ToolRegistry` keeps its tools in: a `Map` that records the name each tool is set under ({@link noteRegisteredToolName}). */
export class RegisteredToolMap extends Map<ToolName, ToolDefinition> {
  override set(name: ToolName, tool: ToolDefinition): this {
    if (typeof name === "string" && ((typeof tool === "object" && tool !== null) || typeof tool === "function")) noteRegisteredToolName(tool, name);
    return super.set(name, tool);
  }
}

/** Internal registration source for a tool definition (such as `"mcp:<server>"`). */
const toolSources = new WeakMap<object, string>();

/** Records the internal registration source of `tool`. */
export function noteToolSource(tool: object, source: string): void {
  toolSources.set(tool, source);
}

/** Returns the internal registration source recorded for `tool`, or `undefined`. */
export function notedToolSource(tool: object): string | undefined {
  return toolSources.get(tool);
}

/** Where a tool came from: the source recorded for it, else the MCP server its annotations name, else `"host"`. */
export function toolRegistrationSource(tool: ToolDefinition): string {
  const noted = notedToolSource(tool);
  if (noted !== undefined) return noted;
  const annotations = ownField(tool, "annotations");
  const provenance = annotations != null && typeof annotations === "object" ? ownField(annotations, "provenance") : undefined;
  if (provenance != null && typeof provenance === "object" && ownField(provenance, "kind") === "mcp") {
    const server = ownField(provenance, "source");
    return `mcp:${typeof server === "string" && server.length > 0 ? server : "mcp"}`;
  }
  return "host";
}

const mcpToolSchemas = new WeakSet<object>();

/** `tool`'s input schema, to check its arguments by. An MCP server's is remembered as such for {@link isMcpToolSchema}. */
export function checkedInputSchema(tool: ToolDefinition): JsonObject {
  const schema = tool.inputSchema;
  if (typeof schema === "object" && schema !== null && toolRegistrationSource(tool).startsWith("mcp:")) mcpToolSchemas.add(schema);
  return schema;
}

/** Whether an MCP server wrote this input schema, so its patterns are left to the server. */
export function isMcpToolSchema(schema: object): boolean {
  return mcpToolSchemas.has(schema);
}
