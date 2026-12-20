/**
 * Model rows for the two-level model picker (M1), DERIVED at call time from the connect backbone:
 * `VENDOR_PROFILES[vendor].defaultModel`, the canonical targets of the vendor's model-name shorthands
 * (`src/connect/model-aliases.ts`), AND the live models.dev catalog (`src/connect/models-dev.ts`) — a
 * dated snapshot of REAL ids refreshed from https://models.dev/api.json. No hand-written model table
 * lives here (W1-15): the connect tables + models.dev are the single sources, so a picker row can never
 * drift from what `/model` resolves. Vendors with no catalog entry (e.g. local Ollama) still get their
 * default plus a "type a custom model id" escape hatch — we never ship invented ids; once a probe has
 * found the local server running, they list the models it has installed instead. Selecting a row
 * routes through the REAL `/model <id>` switch.
 */
import { VENDOR_PROFILES, isCodexBackend } from "../../connect/backend.js";
import { codexSupportedModels } from "../../connect/codex-models.js";
import { canonicalizeModelAlias, modelAliasNames } from "../../connect/model-aliases.js";
import {
  catalogModelIdsForVendor,
  catalogModelLifecycleForVendor,
  catalogRatesForVendor,
  isNewCatalogModel,
  type ModelLifecycle,
} from "../../connect/models-dev.js";
import { rememberedLocalServerModels } from "../../connect/local-server-probe.js";
import { checkManagedModelPolicy, loadManagedSettings } from "../managed-settings.js";
import {
  isModelHidden,
  loadModelRegistry,
  overlayModelsForVendor,
  overlayRatesForVendor,
} from "../../connect/model-registry-overlay.js";
import type { ConnectVendor } from "../../connect/store.js";
import {
  cliModelRatesForVendor,
  estimateModelDailyCost,
  type ModelRate,
  type ModelRateTable,
  type ModelCostEstimate,
  type UsageVolume,
} from "../model-cost.js";

/** Sentinel row: lets the operator type an arbitrary model id the catalog doesn't list. */
export const CUSTOM_MODEL_ENTRY = "+ type a custom model id…";

function isConnectVendor(vendor: string): vendor is ConnectVendor {
  return vendor in VENDOR_PROFILES;
}

function lifecycleVendor(vendor: string): string {
  return vendor === "claude-code" ? "anthropic" : vendor;
}

function isDeprecatedModel(vendor: string, modelId: string): boolean {
  return catalogModelLifecycleForVendor(lifecycleVendor(vendor))[modelId]?.status === "deprecated";
}

/**
 * Canonical known model ids for a vendor: the alias-table targets FIRST (curated, memorable ids like
 * `claude-opus-4-8`), then the live models.dev catalog ids (a dated real snapshot, refreshed at
 * runtime). Deduped, deterministic order. Vendors with neither (e.g. local Ollama) yield `[]`.
 */
export function catalogModelsForVendor(
  vendor: string,
  authMode?: "oauth" | "apiKey",
): readonly string[] {
  const registry = loadModelRegistry();
  if (vendor === "claude-code") {
    const aliasIds = modelAliasNames("anthropic").map((name) =>
      canonicalizeModelAlias("anthropic", name),
    );
    const ids = [...new Set([...aliasIds, ...catalogModelIdsForVendor("anthropic")])]
      .filter((id) => !isDeprecatedModel(vendor, id));
    return registry.hide.length === 0 && !registry.models.some((model) => model.hidden === true)
      ? ids
      : ids.filter((id) => !isModelHidden(vendor, id, registry));
  }
  if (!isConnectVendor(vendor)) {
    // A provider from the model registry overlay (~/.omega/models.json) lists the models filed under it there.
    return overlayModelsForVendor(vendor, registry).map((model) => model.id);
  }
  // On the ChatGPT-account Codex backend (openai + oauth) the full OpenAI catalog does NOT apply — the
  // backend rejects everything except the Codex-supported ids. Listing gpt-5.5-pro/gpt-4o/etc. there
  // only offers picks that 400. Restrict the list so the picker shows only what actually works; the
  // api-key path keeps the full catalog (those -pro models DO work with an OpenAI API key).
  if (isCodexBackend(vendor, authMode)) {
    return [...codexSupportedModels()]
      .filter((id) => !isDeprecatedModel(vendor, id))
      .filter((id) => !isModelHidden(vendor, id, registry));
  }
  const aliasIds = modelAliasNames(vendor).map((name) => canonicalizeModelAlias(vendor, name));
  // The overlay layers over the catalog at read time: its models join the list, its `hide` entries leave it.
  const overlayIds = overlayModelsForVendor(vendor, registry).map((model) => model.id);
  const ids = [...new Set([...aliasIds, ...overlayIds, ...catalogModelIdsForVendor(vendor)])]
    .filter((id) => !isDeprecatedModel(vendor, id));
  return registry.hide.length === 0 && !registry.models.some((model) => model.hidden === true)
    ? ids
    : ids.filter((id) => !isModelHidden(vendor, id, registry));
}

/**
 * The model rows to show for a vendor: the caller's configured default first, then the vendor's
 * CURRENT connect default, then the alias-derived + models.dev catalog (deduped), then the custom-id
 * sentinel. Pure + testable (reads the SYNC catalog accessor, which serves the bundled snapshot merged
 * with any live refresh).
 */
export function modelsForVendor(
  vendor: string,
  defaultModel: string,
  authMode?: "oauth" | "apiKey",
): readonly string[] {
  // A local server (Ollama, LM Studio) that a probe found lists the models it really has installed
  // (connect/local-server-probe.ts), not a profile default it may not have.
  const installed = rememberedLocalServerModels(vendor, defaultModel);
  if (installed !== undefined) {
    return [...installed, CUSTOM_MODEL_ENTRY];
  }
  // On the Codex backend the vendor's api-key profile default (gpt-4o) is NOT usable, so don't seed it
  // — the caller's (auth-aware) defaultModel + the Codex-supported list are the only valid rows.
  const profileDefault =
    isConnectVendor(vendor) && !isCodexBackend(vendor, authMode)
      ? VENDOR_PROFILES[vendor].defaultModel
      : "";
  const ordered = [
    defaultModel,
    profileDefault,
    ...catalogModelsForVendor(vendor, authMode),
  ].filter((m) => m.length > 0);
  return [...new Set(ordered), CUSTOM_MODEL_ENTRY];
}

/**
 * The rate table to price a vendor's picker rows: every models.dev rate for that vendor, with the vendor
 * list prices `@omega/core` carries for that vendor's own route ({@link cliModelRatesForVendor}) layered
 * ON TOP, so a price read from the vendor's page wins for any id it covers (models.dev only fills the
 * gaps). This is what makes the expensive-switch cost guard fire across ALL vendors. Every models.dev
 * rate is marked `provisional`; a vendor list price is not.
 */
export function ratesForVendor(vendor: string): ModelRateTable {
  const rows: Record<string, ModelRate> = {};
  for (const [id, pair] of Object.entries(catalogRatesForVendor(vendor))) {
    const inputPer1MUsd = pair[0];
    const outputPer1MUsd = pair[1];
    if (typeof inputPer1MUsd === "number" && typeof outputPer1MUsd === "number") {
      rows[id] = { inputPer1MUsd, outputPer1MUsd, provisional: true };
    }
  }
  // The vendor's own list price wins over the models.dev catalog for the ids it covers, and a price the person wrote
  // in the model registry overlay wins over both (it is what they pay; it is not provisional).
  const overlay: Record<string, ModelRate> = {};
  for (const [id, [inputPer1MUsd, outputPer1MUsd]] of overlayRatesForVendor(vendor)) {
    overlay[id] = { inputPer1MUsd, outputPer1MUsd, provisional: false };
  }
  return { ...rows, ...cliModelRatesForVendor(vendor), ...overlay };
}

/** Whether a picked row is the custom-id sentinel (vs a real model id). */
export function isCustomModelEntry(row: string): boolean {
  return row === CUSTOM_MODEL_ENTRY;
}

/**
 * A picker row plus its cost-aware annotation (W3-10). `id` is the same value {@link modelsForVendor}
 * yields; `custom` flags the type-a-custom-id sentinel; `cost` is a projected `≈ $/day` at the
 * operator's metered volume — present ONLY for a real, priced model when a usage volume is supplied
 * (see {@link estimateModelDailyCost}), so a row never shows an invented figure.
 */
export interface ModelCatalogRow {
  readonly id: string;
  readonly custom: boolean;
  readonly cost?: ModelCostEstimate;
  /** A model refresh added this id recently (connect/model-list-refresh.ts); the picker marks it "new". */
  readonly isNew?: true;
  /**
   * No rate is known for this id, so the picker says "price unknown" wherever it would show a price (a
   * new row, or any row when costs are shown) instead of a figure. Never set for a priced model.
   */
  readonly priceUnknown?: true;
  /** Lifecycle from models.dev; deprecated rows only remain when they are the configured default. */
  readonly lifecycle?: ModelLifecycle;
  /** Present when managed settings make this row unavailable; the row stays visible so the reason is clear. */
  readonly managedPolicyReason?: string;
}

/**
 * The picker rows for a vendor, in the same order as {@link modelsForVendor}, each annotated with a
 * cost estimate when `usageVolume` is provided. The connect tables remain the single source of model
 * ids — this only decorates them; no hand-written model table is reintroduced. Pure + testable.
 */
export function modelRowsForVendor(
  vendor: string,
  defaultModel: string,
  usageVolume?: UsageVolume,
  rates?: ModelRateTable,
  authMode?: "oauth" | "apiKey",
  env?: NodeJS.ProcessEnv,
): readonly ModelCatalogRow[] {
  // Default the rate table to the vendor's models.dev-backed rates so a cost estimate can appear for
  // any priced model, not only the two hand-priced house entries. An explicit `rates` (e.g. the
  // ratified billing table) still wins.
  const rateTable = rates ?? ratesForVendor(vendor);
  const now = Date.now();
  const lifecycle = catalogModelLifecycleForVendor(lifecycleVendor(vendor));
  const managed = loadManagedSettings(env ?? process.env);
  const managedPolicyReason = (id: string): string | undefined => {
    if (managed.failClosed === true) return "Model switching is blocked because managed settings failed closed.";
    const check = checkManagedModelPolicy(managed.settings, id, vendor);
    return check.allowed ? undefined : check.reason;
  };
  const modelIds = modelsForVendor(vendor, defaultModel, authMode);
  const fallbackReplacement = modelIds.find((candidate) =>
    !isCustomModelEntry(candidate) && !isDeprecatedModel(vendor, candidate),
  );
  return modelIds.map((id) => {
    const policyReason = isCustomModelEntry(id) ? undefined : managedPolicyReason(id);
    if (isCustomModelEntry(id)) {
      return { id, custom: true };
    }
    const cost = estimateModelDailyCost(id, usageVolume, rateTable);
    // A rate is known only when the table carries this exact id; there is no family or prefix guess.
    const priced = Object.hasOwn(rateTable, id);
    const modelLifecycle = lifecycle[id];
    const replacement = modelLifecycle?.status === "deprecated"
      ? (modelLifecycle.replacement ?? fallbackReplacement)
      : modelLifecycle?.replacement;
    return {
      id,
      custom: false,
      ...(cost !== undefined ? { cost } : {}),
      ...(isNewCatalogModel(vendor, id, now) ? { isNew: true as const } : {}),
      ...(priced ? {} : { priceUnknown: true as const }),
      ...(modelLifecycle !== undefined
        ? { lifecycle: { ...modelLifecycle, ...(replacement !== undefined ? { replacement } : {}) } }
        : {}),
      ...(policyReason !== undefined ? { managedPolicyReason: policyReason } : {})
    };
  });
}
