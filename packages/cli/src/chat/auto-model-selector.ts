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

export type AutoModelOutcomeKind =
  | "success"
  | "failed-verify"
  | "tool-error-loop"
  | "user-correction"
  | "failed";

export interface AutoModelPerformance {
  readonly vendor: string;
  readonly model: string;
  readonly turns: number;
  readonly successes: number;
  readonly failedVerifications: number;
  readonly toolErrorLoops: number;
  readonly userCorrections: number;
  readonly failures: number;
  readonly retries: number;
  readonly successRate: number;
  readonly failedVerifyRate: number;
  readonly retryRate: number;
}

export interface AutoModelEscalation {
  readonly fromModel: string;
  readonly fromTier: AutoModelTier;
  readonly minimumTier: AutoModelTier;
  /**
   * The model to skip next turn: set only when the escalation moves to a stronger tier. On the top
   * tier the next turn stays on an equal model instead of falling to a weaker one.
   */
  readonly excludeModel?: string;
  readonly reason: string;
}

export interface AutoModelOutcomeTracker {
  readonly noteSelection: (selection: AutoModelTurnSelection) => void;
  readonly noteUserCorrection: (prompt: string) => AutoModelEscalation | undefined;
  readonly takeEscalation: () => AutoModelEscalation | undefined;
  readonly record: (input: {
    readonly selection: AutoModelTurnSelection;
    readonly outcome: AutoModelOutcomeKind;
  }) => void;
  readonly performance: () => readonly AutoModelPerformance[];
}

export type AutoModelCommandAction =
  { readonly action: "on" } | { readonly action: "off" } | { readonly action: "status" };

const IMAGE_MENTION_RE = /(?:^|\s|@)[^\s]+\.(?:png|jpe?g|webp|gif|bmp|tiff)\b/iu;
const COMPLEX_PROMPT_RE =
  /\b(?:architect(?:ure)?|refactor|debug|root[- ]?cause|race[- ]?condition|deadlock|security|vulnerab(?:ility|le)|audit|algorithm|prove|formal(?:ly)?|verify|migration|multi-?file|concurrency|distributed|benchmark)\b/iu;
const FAST_PROMPT_RE =
  /^(?:hi|hello|hey|thanks|thank you|ok|yes|no|what is|what's|define|list|show|when|who|where)\b/iu;
const USER_CORRECTION_RE =
  /^(?:no[,.]?\s*)?(?:that(?:'s| is)|this is|you(?:'re| are))\s+(?:wrong|incorrect|not right)\b|\b(?:your|the)\s+(?:answer|result|solution)\s+is\s+(?:wrong|incorrect)\b/iu;

const AUTO_MODEL_TIER_ORDER: readonly AutoModelTier[] = ["fast", "balanced", "frontier", "multimodal"];
/** What a failed turn escalates through. Multimodal is a capability, not a stronger route than frontier. */
const AUTO_MODEL_ESCALATION_LADDER: readonly AutoModelTier[] = ["fast", "balanced", "frontier"];

function tierRank(tier: AutoModelTier): number {
  return AUTO_MODEL_TIER_ORDER.indexOf(tier);
}

function maxTier(a: AutoModelTier, b: AutoModelTier): AutoModelTier {
  return tierRank(a) >= tierRank(b) ? a : b;
}

export function nextAutoModelTier(tier: AutoModelTier): AutoModelTier {
  const rung = AUTO_MODEL_ESCALATION_LADDER.indexOf(tier);
  return rung < 0 || rung === AUTO_MODEL_ESCALATION_LADDER.length - 1 ? tier : AUTO_MODEL_ESCALATION_LADDER[rung + 1]!;
}

/** Whether a failed turn on `tier` has a stronger route to escalate to. */
export function autoModelCanEscalate(tier: AutoModelTier): boolean {
  return nextAutoModelTier(tier) !== tier;
}

export function isAutoModelUserCorrection(prompt: string): boolean {
  return USER_CORRECTION_RE.test(prompt.trim());
}

function escalationFor(selection: AutoModelTurnSelection, reason: string): AutoModelEscalation {
  const minimumTier = nextAutoModelTier(selection.tier);
  return {
    fromModel: selection.model,
    fromTier: selection.tier,
    minimumTier,
    ...(tierRank(minimumTier) > tierRank(selection.tier) ? { excludeModel: selection.model } : {}),
    reason,
  };
}

export function createAutoModelOutcomeTracker(maxRecent = 100): AutoModelOutcomeTracker {
  const records: Array<{
    readonly selection: AutoModelTurnSelection;
    readonly outcome: AutoModelOutcomeKind;
  }> = [];
  let lastSelection: AutoModelTurnSelection | undefined;
  let pendingEscalation: AutoModelEscalation | undefined;

  const queueEscalation = (selection: AutoModelTurnSelection, reason: string): AutoModelEscalation => {
    const next = escalationFor(selection, reason);
    pendingEscalation = pendingEscalation === undefined
      ? next
      : {
          ...next,
          minimumTier: maxTier(pendingEscalation.minimumTier, next.minimumTier),
          reason: `${pendingEscalation.reason}; ${reason}`,
        };
    return pendingEscalation;
  };

  return {
    noteSelection(selection) {
      lastSelection = selection;
    },
    noteUserCorrection(prompt) {
      if (!isAutoModelUserCorrection(prompt) || lastSelection === undefined) {
        return undefined;
      }
      const escalation = queueEscalation(lastSelection, "the user reported the previous answer was wrong");
      records.push({ selection: lastSelection, outcome: "user-correction" });
      if (records.length > maxRecent) records.splice(0, records.length - maxRecent);
      return escalation;
    },
    takeEscalation() {
      const escalation = pendingEscalation;
      pendingEscalation = undefined;
      return escalation;
    },
    record({ selection, outcome }) {
      lastSelection = selection;
      records.push({ selection, outcome });
      if (records.length > maxRecent) records.splice(0, records.length - maxRecent);
      if (outcome !== "success") {
        queueEscalation(selection, outcome === "failed-verify"
          ? "verification failed"
          : outcome === "tool-error-loop"
            ? "the same tool failed repeatedly"
            : outcome === "failed"
              ? "the model turn failed"
              : "the user reported the previous answer was wrong");
      }
    },
    performance() {
      const grouped = new Map<string, {
        vendor: string;
        model: string;
        turns: number;
        successes: number;
        failedVerifications: number;
        toolErrorLoops: number;
        userCorrections: number;
        failures: number;
        retries: number;
      }>();
      for (const record of records) {
        const key = `${record.selection.vendor}\u0000${record.selection.model}`;
        const current = grouped.get(key) ?? {
          vendor: record.selection.vendor,
          model: record.selection.model,
          turns: 0,
          successes: 0,
          failedVerifications: 0,
          toolErrorLoops: 0,
          userCorrections: 0,
          failures: 0,
          retries: 0,
        };
        current.turns += 1;
        if (record.outcome === "success") current.successes += 1;
        if (record.outcome === "failed-verify") current.failedVerifications += 1;
        if (record.outcome === "tool-error-loop") current.toolErrorLoops += 1;
        if (record.outcome === "user-correction") current.userCorrections += 1;
        if (record.outcome === "failed") current.failures += 1;
        if (record.outcome !== "success") current.retries += 1;
        grouped.set(key, current);
      }
      return [...grouped.values()].map((row) => ({
        ...row,
        successRate: row.turns === 0 ? 0 : Math.round((row.successes / row.turns) * 100),
        failedVerifyRate: row.turns === 0 ? 0 : Math.round((row.failedVerifications / row.turns) * 100),
        retryRate: row.turns === 0 ? 0 : Math.round((row.retries / row.turns) * 100),
      }));
    },
  };
}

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

export function classifyAutoModelOutcome(input: {
  readonly verifyVerdict?: string;
  readonly toolResults?: readonly { readonly name: string; readonly ok: boolean; readonly error?: string }[];
  readonly turnFailed?: boolean;
}): AutoModelOutcomeKind {
  if (input.verifyVerdict === "fail") {
    return "failed-verify";
  }
  const failedTools = (input.toolResults ?? []).filter((result) => !result.ok);
  const repeatedFailure = failedTools.some((result, index) =>
    failedTools.slice(0, index).some((prior) => prior.name === result.name && prior.error === result.error),
  );
  if (repeatedFailure || failedTools.length >= 3) {
    return "tool-error-loop";
  }
  return input.turnFailed === true ? "failed" : "success";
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
  /** Minimum tier requested by closed-loop feedback from the previous turn. */
  readonly minimumTier?: AutoModelTier;
  /** Avoid retrying the exact model that just failed when an alternative is configured. */
  readonly excludeModel?: string;
}): AutoModelTurnSelection {
  const classification = classifyAutoModelTask({
    prompt: input.prompt,
    ...(input.hasImages !== undefined ? { hasImages: input.hasImages } : {}),
  });
  const tier = input.minimumTier === undefined ? classification.tier : maxTier(classification.tier, input.minimumTier);
  const escalationReason = input.minimumTier !== undefined && tier !== classification.tier
    ? `; escalated to ${tier} after ${input.minimumTier} feedback`
    : input.minimumTier !== undefined
      ? `; retained ${tier} after feedback (no stronger tier available)`
      : "";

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
      tier,
      reason: `${classification.reason}${escalationReason}; kept active model (no alternate configured route)`,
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
      if (input.excludeModel !== undefined && modelId === input.excludeModel) continue;
      const score = scoreModelForTier(
        candidate.vendor,
        modelId,
        candidate.defaultModel,
        tier,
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
    tier,
    reason: `${classification.reason}${escalationReason}`,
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
