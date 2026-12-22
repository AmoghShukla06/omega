/** Chat's explicit forge control must retain core's late-bound registry name guard. */
import { RuntimeToolForge, normaliseForgedToolName, reservedBuiltInToolNameReason, type ToolDefinition, type ToolForgeResult } from "@omega/core";

type ChatForgeNameSource = Pick<RuntimeToolForge, "getRegisteredTool" | "forgesUsed"> & {
  readonly hasStoredTool: ((name: string) => boolean) | undefined;
};

/** Bound after createOmega; get() reads the live registry, including agents registered later. */
export interface ChatForgeNameRegistry {
  get(name: string): ToolDefinition | undefined;
}

type NameRefusal = { readonly kind: "name-taken" | "already-available"; readonly name: string; readonly reason: string };

/**
 * Mirror core/forge-name-guard.ts:forgeNameRefusal, without exporting a core API.
 * The runtime registry keys each tool by its name. isRegisteredTool is core's
 * identity-or-issued-handle predicate, including handles retained after retirement;
 * a same-name copy or another forge's handle is not this forge's tool.
 */
function registryRefusal(engine: ChatForgeNameSource, registry: ChatForgeNameRegistry | undefined, capability: string): NameRefusal | undefined {
  // Core's one tool-name rule; a capability with no usable name is core's forge to refuse (empty-name).
  const name = normaliseForgedToolName(capability);
  if (name === undefined) return undefined;
  if (reservedBuiltInToolNameReason(name) !== undefined) return undefined;
  const holder = registry?.get(name);
  if (holder !== undefined && !RuntimeToolForge.isRegisteredTool(engine, holder)) {
    return { kind: "name-taken", name, reason: `name taken by another tool, "${name}"; forge it under another capability name` };
  }
  if (engine.getRegisteredTool(name) !== undefined) {
    return { kind: "already-available", name, reason: `already available: ${name}; call it` };
  }
  return undefined;
}

export function chatForgeNameRefusal(engine: ChatForgeNameSource, registry: ChatForgeNameRegistry | undefined, capability: string): ToolForgeResult | undefined {
  const refusal = registryRefusal(engine, registry, capability);
  const refused = (): ToolForgeResult | undefined => refusal === undefined ? undefined : {
    adopted: false, result: { abandonedReason: refusal.kind, tool: refusal.name }, forgesUsed: engine.forgesUsed, reason: refusal.reason,
    refused: refusal.kind, toolName: refusal.name // the typed reason and the name, as core's guard reports them
  };
  // A foreign registry holder takes precedence, just as in core. Keep the already
  // reviewed chat refusal for stored names (including retired records) unchanged.
  if (refusal?.kind === "name-taken") return refused();
  const stored = normaliseForgedToolName(capability);
  if (stored !== undefined && engine.hasStoredTool?.(stored)) return {
    adopted: false, result: { refused: "stored-tool" }, forgesUsed: engine.forgesUsed, refused: "already-available", toolName: stored,
    reason: "A stored tool already has that name. Use improve_tool for repairs, or choose a new name."
  };
  return refused();
}
