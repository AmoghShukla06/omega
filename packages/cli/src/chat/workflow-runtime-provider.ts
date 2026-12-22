import type { ModelProvider } from "@omega/core";
import { createDeferredToolsProvider } from "./deferred-tools-provider.js";
import type { ChatToolSurface } from "./tool-surface.js";
import { createWorkflowOrganismEntryProvider } from "./workflow-organism-entry-provider.js";

export interface ChatWorkflowProviderRegistry {
  register(provider: ModelProvider): void;
}

/**
 * The tool surface each chat runtime's provider registry was built with. Every later registration
 * on that registry — a `/model` switch, a provider rebind, a recovery — re-wraps the new vendor with
 * the SAME surface, so MCP and forged tools cannot silently turn deferred after the first switch.
 */
const toolSurfaceByRegistry = new WeakMap<ChatWorkflowProviderRegistry, ChatToolSurface>();

export function bindChatToolSurfaceToRegistry(
  registry: ChatWorkflowProviderRegistry,
  surface: ChatToolSurface,
): void {
  toolSurfaceByRegistry.set(registry, surface);
}

export function createChatWorkflowRuntimeProvider(
  provider: ModelProvider,
  toolSurface?: ChatToolSurface,
): ModelProvider {
  // The compaction fork replays what reached the vendor, so its recording layer sits beneath the chat's
  // wrappers. Lean with nothing deferred still registers the vendor itself (no layer, so no fork).
  if (toolSurface?.mode === "lean") {
    if (toolSurface.deferred.size === 0) return provider;
    const leaf = recordChatRequests(provider);
    return withChatRequestLeaf(createDeferredToolsProvider(leaf, toolSurface), leaf);
  }
  const leaf = recordChatRequests(provider);
  return withChatRequestLeaf(createWorkflowOrganismEntryProvider(
    toolSurface === undefined ? leaf : createDeferredToolsProvider(leaf, toolSurface),
  ), leaf);
}

export function registerChatWorkflowRuntimeProvider(
  registry: ChatWorkflowProviderRegistry,
  provider: ModelProvider,
): void {
  registry.register(createChatWorkflowRuntimeProvider(provider, toolSurfaceByRegistry.get(registry)));
}

// Declared last so the lines above keep their numbers (docs cite them). Imports are hoisted.
import { recordChatRequests, withChatRequestLeaf } from "./compaction-fork.js";
