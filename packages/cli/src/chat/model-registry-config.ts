/**
 * What `/config` (and `/settings`) shows about the model registry overlay: the active model's context window and
 * where it came from, its compaction settings, and the overlay files. Read-only; nothing here prints a key.
 */
import { modelContextWindow, type ModelProvider } from "@omega/core";
import {
  effectiveCompactionSettings,
  loadModelRegistry,
  overlaySessionContextWindow,
  type ResolvedCompactionSettings,
} from "../connect/model-registry-overlay.js";
import { contextWindowForModel } from "./tui/context-ledger.js";

export interface ChatModelRegistryConfigView {
  readonly contextWindow: number;
  /** Where the active context window came from. */
  readonly contextWindowSource: "overlay" | "option" | "provider" | "route" | "catalog" | "family" | "default";
  readonly compaction: ResolvedCompactionSettings;
  readonly files: readonly {
    readonly layer: "global" | "project";
    readonly path: string;
    readonly errors: number;
    /** A project file in a folder that is not trusted: nothing in it applies. */
    readonly untrusted?: true;
  }[];
  readonly models: number;
  readonly providers: number;
  readonly hidden: number;
}

/**
 * The view for the active model under the session's `vendor` (the provider it runs on; undefined when the session
 * names none). The window and its source come from the same lookup, so they cannot disagree.
 */
export function modelRegistryConfigView(
  model: string,
  provider?: ModelProvider,
  vendor?: string,
): ChatModelRegistryConfigView {
  const registry = loadModelRegistry();
  return {
    contextWindow: contextWindowForModel(model, provider, vendor),
    contextWindowSource: (() => {
      if (overlaySessionContextWindow(model, provider, vendor, registry) !== undefined) return "overlay" as const;
      return modelContextWindow(provider ?? model).source;
    })(),
    compaction: effectiveCompactionSettings(model, vendor, registry),
    files: registry.files
      .filter((file) => file.exists)
      .map((file) => ({
        layer: file.layer,
        path: file.path,
        errors: file.errors.length,
        ...(file.untrusted === true ? { untrusted: true as const } : {}),
      })),
    models: registry.models.length,
    providers: registry.providers.length,
    hidden: registry.hide.length + registry.models.filter((entry) => entry.hidden === true).length,
  };
}
