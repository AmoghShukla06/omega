import { VENDOR_PROFILES, isCodexBackend, vendorForBackend } from "../connect/backend.js";
import { rememberedLocalServerModels } from "../connect/local-server-probe.js";
import { codexSupportedModels } from "../connect/codex-models.js";
import { canonicalizeModelAlias, modelAliasNames } from "../connect/model-aliases.js";
import { catalogModelIdsForVendor } from "../connect/models-dev.js";
import type { ConnectVendor } from "../connect/store.js";

export type AutoModelTier = "fast" | "balanced" | "frontier" | "multimodal";

export interface AutoModelCandidate {
  readonly vendor: string;
  readonly configured: boolean;
  readonly defaultModel: string;
  readonly models?: readonly string[];
  readonly authMode?: "oauth" | "apiKey";
}

export interface AutoModelTaskClassification {
  readonly tier: AutoModelTier;
  readonly reason: string;
}

export interface AutoModelTurnSelection {
  readonly vendor: string;
  readonly model: string;
  readonly tier: AutoModelTier;
  readonly reason: string;
  readonly switched: boolean;
}

export type AutoModelCommandAction =
  { readonly action: "on" } | { readonly action: "off" } | { readonly action: "status" };

const IMAGE_MENTION_RE = /(?:^|\s|@)[^\s]+\.(?:png|jpe?g|webp|gif|bmp|tiff)\b/iu;
const COMPLEX_PROMPT_RE =
  /\b(?:architect(?:ure)?|refactor|debug|root[- ]?cause|race[- ]?condition|deadlock|security|vulnerab(?:ility|le)|audit|algorithm|prove|formal(?:ly)?|verify|migration|multi-?file|concurrency|distributed|benchmark)\b/iu;
const FAST_PROMPT_RE =
  /^(?:hi|hello|hey|thanks|thank you|ok|yes|no|what is|what's|define|list|show|when|who|where)\b/iu;

function isConnectVendorName(vendor: string): vendor is ConnectVendor {
  return Object.hasOwn(VENDOR_PROFILES, vendor);
}

/**
 * Parse `/model auto [on|off|status]` targets. Returns `undefined` when the target does not address
 * automatic model selection.
 */
export function parseAutoModelArgument(
  rawTarget: string | undefined,
): AutoModelCommandAction | undefined {
  const tokens = (rawTarget ?? "")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0 || tokens[0]!.toLowerCase() !== "auto") {
    return undefined;
  }
  if (tokens.length === 1) {
    return { action: "on" };
  }
  const sub = tokens[1]!.toLowerCase();
  if (tokens.length === 2 && (sub === "on" || sub === "enable")) {
    return { action: "on" };
  }
  if (tokens.length === 2 && (sub === "off" || sub === "disable")) {
    return { action: "off" };
  }
  if (tokens.length === 2 && sub === "status") {
    return { action: "status" };
  }
  return undefined;
}

/**
 * Pure, deterministic classification of a single turn into a routing tier with a human explanation.
 */
export function classifyAutoModelTask(input: {
  readonly prompt: string;
  readonly hasImages?: boolean;
}): AutoModelTaskClassification {
  const trimmed = input.prompt.trim();
  if (input.hasImages === true || IMAGE_MENTION_RE.test(trimmed)) {
    return {
      tier: "multimodal",
      reason: "multimodal/image input detected",
    };
  }
  const hasCodeFence = trimmed.includes("```");
  if (COMPLEX_PROMPT_RE.test(trimmed) || hasCodeFence || trimmed.length >= 320) {
    return {
      tier: "frontier",
      reason: hasCodeFence
        ? "code-heavy prompt routed to frontier tier"
        : trimmed.length >= 320
          ? "long multi-constraint prompt routed to frontier tier"
          : "complex coding/reasoning prompt routed to frontier tier",
    };
  }
  if (
    trimmed.length > 0 &&
    trimmed.length <= 80 &&
    !trimmed.includes("\n") &&
    (FAST_PROMPT_RE.test(trimmed) || trimmed.length <= 36)
  ) {
    return {
      tier: "fast",
      reason: "short lightweight query routed to fast tier",
    };
  }
  return {
    tier: "balanced",
    reason: "general turn routed to balanced tier",
  };
}

function candidateModels(candidate: AutoModelCandidate): readonly string[] {
  if (candidate.models !== undefined && candidate.models.length > 0) {
    return [...new Set([candidate.defaultModel, ...candidate.models].filter((m) => m.length > 0))];
  }
  if (isConnectVendorName(candidate.vendor)) {
    const vendor = candidate.vendor as ConnectVendor;
    if (isCodexBackend(vendor, candidate.authMode)) {
      return [
        ...new Set([candidate.defaultModel, ...codexSupportedModels()].filter((m) => m.length > 0)),
      ];
    }
    const aliasIds = modelAliasNames(vendor).map((alias) => canonicalizeModelAlias(vendor, alias));
    return [
      ...new Set(
        [
          candidate.defaultModel,
          VENDOR_PROFILES[vendor].defaultModel,
          ...aliasIds,
          ...catalogModelIdsForVendor(vendor),
        ].filter((m) => m.length > 0),
      ),
    ];
  }
  return candidate.defaultModel.length > 0 ? [candidate.defaultModel] : [];
}

function scoreModelForTier(
  vendor: string,
  modelId: string,
  defaultModel: string,
  tier: AutoModelTier,
  isCurrentVendor: boolean,
): number {
  const id = modelId.toLowerCase();
  const isMiniOrNano =
    /\b(?:haiku|flash|mini|nano|lite|instant|small)\b|(?:^|[\/-])(?:haiku|flash|mini|nano|lite|instant|fast)(?:$|[\/-]|\d)/iu.test(
      id,
    );
  const isFrontier =
    /\b(?:opus|o3|o4|reasoner)\b|opus-4|gpt-5\.[45]|gpt-5(?!-mini|-nano)|gemini-2\.5-pro|gemini-3(?![\d.]*-flash)/iu.test(
      id,
    );
  const isBalanced = /\b(?:sonnet|gpt-4o|gpt-5-mini|gemini-\d+(?:\.\d+)?-flash|deepseek-chat)\b/iu.test(id);
  const isMultimodal =
    /gemini-2\.5|gemini-3|gpt-4o|gpt-5(?!-nano)|claude-(?:opus|sonnet)|vision|-vl\b/iu.test(id);

  let score = modelId === defaultModel ? 8 : 0;
  if (isCurrentVendor) {
    score += 4;
  }

  switch (tier) {
    case "fast": {
      if (isMiniOrNano) score += 60;
      if (/flash|haiku|mini|nano/iu.test(id)) score += 15;
      if (isFrontier) score -= 25;
      if (vendor === "groq" || vendor === "cerebras" || vendor === "google") score += 6;
      break;
    }
    case "frontier": {
      if (isFrontier) score += 65;
      if (/opus-4|gpt-5\.[45]|gemini-2\.5-pro|o3|o4/iu.test(id)) score += 15;
      if (isBalanced) score += 20;
      if (isMiniOrNano) score -= 20;
      if (vendor === "anthropic" || vendor === "openai" || vendor === "google") score += 6;
      break;
    }
    case "multimodal": {
      if (isMultimodal) score += 60;
      if (/gemini-2\.5-pro|gpt-5|gpt-4o|claude-(?:sonnet|opus)/iu.test(id)) score += 15;
      if (vendor === "google" || vendor === "openai" || vendor === "anthropic") score += 6;
      break;
    }
    case "balanced": {
      if (isBalanced) score += 55;
      if (modelId === defaultModel) score += 20;
      if (isFrontier) score += 15;
      if (/nano|lite/iu.test(id)) score -= 10;
      if (vendor === "anthropic" || vendor === "openai" || vendor === "google") score += 4;
      break;
    }
  }
  return score;
}

/**
 * Choose `(vendor, model)` for the upcoming turn across configured candidates with ZERO side effects.
 * Never mutates files, credentials, or network state.
 */
export function selectAutoModelForTurn(input: {
  readonly prompt: string;
  readonly hasImages?: boolean;
  readonly candidates: readonly AutoModelCandidate[];
  readonly currentVendor?: string;
  readonly currentModel: string;
  readonly pinnedVendor?: string;
}): AutoModelTurnSelection {
  const classification = classifyAutoModelTask({
    prompt: input.prompt,
    ...(input.hasImages !== undefined ? { hasImages: input.hasImages } : {}),
  });

  const configuredNonEcho = input.candidates.filter(
    (c) => c.configured && c.vendor.trim().toLowerCase() !== "echo",
  );
  const normalizedPin = input.pinnedVendor?.trim();
  const pool = (() => {
    if (
      normalizedPin !== undefined &&
      normalizedPin.length > 0 &&
      normalizedPin.toLowerCase() !== "auto"
    ) {
      const resolvedPin = (vendorForBackend(normalizedPin) ?? normalizedPin).toLowerCase();
      return configuredNonEcho.filter((c) => c.vendor.toLowerCase() === resolvedPin);
    }
    return configuredNonEcho;
  })();

  if (pool.length === 0) {
    const fallbackVendor = input.currentVendor ?? "echo";
    return {
      vendor: fallbackVendor,
      model: input.currentModel,
      tier: classification.tier,
      reason: `${classification.reason}; kept active model (no alternate configured route)`,
      switched: false,
    };
  }

  let best: { vendor: string; model: string; score: number } | undefined;
  for (const candidate of pool) {
    const models = candidateModels(candidate);
    const isCurrentVendor =
      input.currentVendor !== undefined &&
      candidate.vendor.toLowerCase() === input.currentVendor.toLowerCase();
    for (const modelId of models) {
      const score = scoreModelForTier(
        candidate.vendor,
        modelId,
        candidate.defaultModel,
        classification.tier,
        isCurrentVendor,
      );
      if (best === undefined || score > best.score) {
        best = { vendor: candidate.vendor, model: modelId, score };
      }
    }
  }

  const chosenVendor = best?.vendor ?? input.currentVendor ?? pool[0]!.vendor;
  const chosenModel = best?.model ?? input.currentModel;
  const switched = chosenVendor !== input.currentVendor || chosenModel !== input.currentModel;

  return {
    vendor: chosenVendor,
    model: chosenModel,
    tier: classification.tier,
    reason: classification.reason,
    switched,
  };
}

/**
 * Build per-turn auto-model candidates for line-mode chat. Keyless local servers (Ollama, LM Studio)
 * only count as configured when they are the active/pinned backend or have been probed with installed
 * models, matching the TUI picker behavior.
 */
export function buildLineModeAutoModelCandidates(input: {
  readonly storeCreds: Record<string, { readonly authMode?: "oauth" | "apiKey" } | undefined>;
  readonly env: NodeJS.ProcessEnv;
  readonly activeVendor?: string;
  readonly pinnedVendor?: string;
  readonly isUnusedClaudeToken: (vendor: ConnectVendor, authMode?: "oauth" | "apiKey") => boolean;
  readonly catalogModelsForVendor: (
    vendor: string,
    authMode?: "oauth" | "apiKey",
  ) => readonly string[];
}): readonly AutoModelCandidate[] {
  const pinnedRaw = input.pinnedVendor?.trim();
  const resolvedPinned =
    pinnedRaw !== undefined && pinnedRaw.length > 0 && pinnedRaw.toLowerCase() !== "auto"
      ? (vendorForBackend(pinnedRaw) ?? pinnedRaw).toLowerCase()
      : undefined;
  const activeRaw = input.activeVendor?.trim();
  const resolvedActive =
    activeRaw !== undefined && activeRaw.length > 0
      ? (vendorForBackend(activeRaw) ?? activeRaw).toLowerCase()
      : undefined;
  return (Object.keys(VENDOR_PROFILES) as ConnectVendor[]).map((vendor) => {
    const profile = VENDOR_PROFILES[vendor];
    const cred = Object.hasOwn(input.storeCreds, vendor) ? input.storeCreds[vendor] : undefined;
    const hasCred = cred !== undefined && !input.isUnusedClaudeToken(vendor, cred.authMode);
    const hasEnv = Boolean(profile.apiKeyEnv && input.env[profile.apiKeyEnv]?.trim());
    const probedLocalModels =
      profile.keyless === true
        ? rememberedLocalServerModels(vendor, profile.defaultModel)
        : undefined;
    const isCurrentOrPinnedKeyless =
      profile.keyless === true &&
      (resolvedActive === vendor.toLowerCase() || resolvedPinned === vendor.toLowerCase());
    const configured =
      hasCred ||
      hasEnv ||
      (profile.keyless === true && (isCurrentOrPinnedKeyless || probedLocalModels !== undefined));
    return {
      vendor,
      configured,
      defaultModel: probedLocalModels?.[0] ?? profile.defaultModel,
      ...(cred?.authMode !== undefined ? { authMode: cred.authMode } : {}),
      models: probedLocalModels ?? input.catalogModelsForVendor(vendor, cred?.authMode),
    };
  });
}

export function formatAutoModelTurnReceipt(selection: AutoModelTurnSelection): string {
  return `auto model: ${selection.model} (${selection.vendor}) — ${selection.reason}`;
}
