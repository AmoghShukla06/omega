/**
 * The capability algebra — the single vocabulary Omega uses to say what a model route can and cannot
 * do, and the meet (greatest-lower-bound) that resolves the layers into one answer.
 *
 * The rule this file exists to enforce: **an unknown capability is never optimistically assumed.**
 * On 2026-07-24 a missing `supportsTemperature: false` produced an HTTP 400 that failed every
 * document deliverable, because the flag lived as a constructor argument on one class instead of as
 * data. Here it is data, it is tri-state, and `no` is absorbing: no layer can ever widen what a more
 * authoritative layer forbade.
 */

/**
 * Every capability Omega reasons about. CLOSED on purpose: adding one is a typed change the compiler
 * forces through every descriptor and every consumer. There is no open extension bag — an untyped
 * bag is exactly how a capability gets silently dropped in a merge.
 */
export type ModelCapabilityKey =
  // ── request-shaping (optional parameters; unknown ⇒ OMIT) ───────────────
  | "temperature"
  | "topP"
  | "stopSequences"
  | "seed"
  | "toolChoiceNone"
  | "parallelToolCalls"
  | "structuredOutput"
  | "jsonMode"
  | "promptCaching"
  | "serverSidePersistence"
  | "reasoningEffort"
  | "originalImageDetail"
  // ── hard gates (a task can REQUIRE these; unknown ⇒ FAIL CLOSED) ────────
  | "toolCalling"
  | "streaming"
  | "nonStreaming"
  | "reasoning"
  | "honorsMaxOutputTokens"
  | "visionInput"
  | "audioInput"
  | "videoInput"
  | "fileInput"
  | "interleavedThinking";

/** Optional parameters. When resolution is not `yes`, the parameter is omitted, never sent. */
export const MODEL_REQUEST_SHAPING_CAPABILITIES = [
  "temperature",
  "topP",
  "stopSequences",
  "seed",
  "toolChoiceNone",
  "parallelToolCalls",
  "structuredOutput",
  "jsonMode",
  "promptCaching",
  "serverSidePersistence",
  "reasoningEffort",
  "originalImageDetail"
] as const satisfies readonly ModelCapabilityKey[];

/** Hard gates. When a task declares it needs one of these and resolution is not `yes`, we refuse. */
export const MODEL_HARD_GATE_CAPABILITIES = [
  "toolCalling",
  "streaming",
  "nonStreaming",
  "reasoning",
  "honorsMaxOutputTokens",
  "visionInput",
  "audioInput",
  "videoInput",
  "fileInput",
  "interleavedThinking"
] as const satisfies readonly ModelCapabilityKey[];

/**
 * Every key, exactly once. The `satisfies` pair above plus the length assertion in
 * `capabilities.test.ts` is what makes adding a `ModelCapabilityKey` a compile-or-test failure until it
 * is classified.
 */
export const MODEL_CAPABILITY_KEYS: readonly ModelCapabilityKey[] = [
  ...MODEL_REQUEST_SHAPING_CAPABILITIES,
  ...MODEL_HARD_GATE_CAPABILITIES
];

/** Tri-state. `unknown` is a first-class answer, not a missing field. */
export type ModelCapabilityValue = "yes" | "no" | "unknown";

/**
 * Where a capability value came from. Ordered by how specific the claim is, which is what a refusal
 * message needs to quote: "models.dev catalog, 2026-07-26" is checkable, "unsupported" is not.
 */
export type ModelCapabilitySource =
  /** prefix/family heuristic — lowest trust, only ever fills an `unknown` */
  | "inferred"
  /** hand-curated in-repo model descriptor */
  | "builtin"
  /** models.dev ingest */
  | "catalog"
  /** context and output limits reported by the active provider account or server */
  | "provider"
  /** transport-wide default constraint */
  | "transport"
  /** endpoint constraint declared in-repo (a route forbids it) */
  | "endpoint"
  /** LEARNED from a classified provider rejection */
  | "probe"
  /** explicit user/operator override — may only ever narrow */
  | "user";

const SOURCE_SPECIFICITY: Readonly<Record<ModelCapabilitySource, number>> = {
  inferred: 0,
  builtin: 1,
  catalog: 2,
  provider: 3,
  transport: 3,
  endpoint: 4,
  probe: 5,
  user: 6
};

export interface ModelCapability {
  readonly value: ModelCapabilityValue;
  readonly source: ModelCapabilitySource;
  /** ISO timestamp. REQUIRED when `source === "probe"` so a learned constraint can expire. */
  readonly observedAt?: string;
  /** One line, shown verbatim in the UI and in refusals. Must name the observed failure. */
  readonly note?: string;
}

/**
 * TOTAL, not `Partial`. A missing key is a compile error rather than a silent `undefined` — that is
 * the exhaustiveness rule (`unknown` is how you say "we don't know").
 */
export type ModelCapabilitySet = Readonly<Record<ModelCapabilityKey, ModelCapability>>;

/** Lattice order: `no` < `unknown` < `yes`. The meet is the minimum. */
export function modelCapabilityRank(value: ModelCapabilityValue): 0 | 1 | 2 {
  return value === "no" ? 0 : value === "unknown" ? 1 : 2;
}

/**
 * The meet of two capability claims. `no` is absorbing, `unknown` never promotes to `yes`, and the
 * surviving provenance is the more specific of the two so a refusal can quote a real reason.
 *
 * This single function is what makes a user override incapable of widening: `meet(user:yes,
 * catalog:no) === no`.
 */
export function meetModelCapability(a: ModelCapability, b: ModelCapability): ModelCapability {
  const ra = modelCapabilityRank(a.value);
  const rb = modelCapabilityRank(b.value);
  if (ra < rb) return a;
  if (rb < ra) return b;
  return SOURCE_SPECIFICITY[b.source] > SOURCE_SPECIFICITY[a.source] ? b : a;
}

/** A capability set where every key is `unknown` from the given source. The safe starting point. */
export function unknownModelCapabilitySet(source: ModelCapabilitySource = "inferred"): ModelCapabilitySet {
  const out = {} as Record<ModelCapabilityKey, ModelCapability>;
  for (const key of MODEL_CAPABILITY_KEYS) {
    out[key] = { value: "unknown", source };
  }
  return Object.freeze(out);
}

/**
 * Build a full `ModelCapabilitySet` from a sparse claim map. Keys the caller did not mention resolve to
 * `unknown` — which the safe-by-default rules then handle correctly, rather than to an optimistic
 * `yes`.
 */
export function modelCapabilitySetFrom(
  claims: Partial<Readonly<Record<ModelCapabilityKey, ModelCapabilityValue | ModelCapability>>>,
  source: ModelCapabilitySource
): ModelCapabilitySet {
  const out = {} as Record<ModelCapabilityKey, ModelCapability>;
  for (const key of MODEL_CAPABILITY_KEYS) {
    const claim = claims[key];
    if (claim === undefined) {
      out[key] = { value: "unknown", source };
    } else if (typeof claim === "string") {
      out[key] = { value: claim, source };
    } else {
      out[key] = claim;
    }
  }
  return Object.freeze(out);
}

/**
 * Meet every layer, in order. Layers are applied left to right:
 * `builtin → catalog → transport → endpoint → probe → user`.
 * The result can only ever be as permissive as the *least* permissive layer.
 */
export function meetModelCapabilitySets(...sets: readonly ModelCapabilitySet[]): ModelCapabilitySet {
  if (sets.length === 0) return unknownModelCapabilitySet();
  const out = {} as Record<ModelCapabilityKey, ModelCapability>;
  for (const key of MODEL_CAPABILITY_KEYS) {
    let current = sets[0]![key];
    for (let i = 1; i < sets.length; i += 1) {
      current = meetModelCapability(current, sets[i]![key]);
    }
    out[key] = current;
  }
  return Object.freeze(out);
}

/**
 * A SPARSE contribution to the resolution. Absence of a key means "this layer has no opinion", which
 * is NOT the same as asserting `unknown`: the catalog says nothing about `streaming` (a transport
 * fact) and must not be able to poison the transport's own claim. Only layers that actually speak
 * about a key participate in its meet.
 */
export type ModelCapabilityClaims = Partial<Readonly<Record<ModelCapabilityKey, ModelCapability>>>;

/**
 * Resolve the layers into one total `ModelCapabilitySet`. Keys nobody spoke about come out `unknown` —
 * the safe default, which the Class-1 (omit) and Class-2 (fail closed) rules then handle.
 */
export function resolveModelCapabilities(layers: readonly ModelCapabilityClaims[]): ModelCapabilitySet {
  const out = {} as Record<ModelCapabilityKey, ModelCapability>;
  for (const key of MODEL_CAPABILITY_KEYS) {
    let current: ModelCapability | undefined;
    for (const layer of layers) {
      const claim = layer[key];
      if (claim === undefined) continue;
      current = current === undefined ? claim : meetModelCapability(current, claim);
    }
    out[key] = current ?? { value: "unknown", source: "inferred" };
  }
  return Object.freeze(out);
}

/** A numeric limit with provenance. Absent means unknown, which is NOT the same as unlimited. */
export interface LimitValue {
  readonly value: number;
  readonly source: ModelCapabilitySource;
}

/**
 * A model route's token limits, each with where the number came from. `inputTokens` is kept apart
 * from `contextTokens` because some models accept less input than their full context window (the rest
 * is reserved for output). Compaction budgets against `inputTokens`; completion budgets against
 * `outputTokens`.
 */
export interface ModelLimits {
  /** The whole context window, input and output together, in tokens. When absent, budgets assume 8192. */
  readonly contextTokens?: LimitValue;
  /** The most input tokens a request may carry. When absent, `contextTokens` is used, else 6144. */
  readonly inputTokens?: LimitValue;
  /** The most tokens the model may generate in one call. When absent, budgets assume 2048. */
  readonly outputTokens?: LimitValue;
}

/**
 * When a limit is unknown, budget against this floor and stamp the receipt `limitsAssumed`. Never
 * treat an unknown limit as infinity — that is how a request gets built that the route cannot accept.
 */
export const UNKNOWN_LIMIT_FLOOR = Object.freeze({
  contextTokens: 8_192,
  inputTokens: 6_144,
  outputTokens: 2_048
});

/** The narrower of two limits wins, so an endpoint can cap a model but never widen it. */
export function meetLimits(a: ModelLimits, b: ModelLimits): ModelLimits {
  const pick = (x: LimitValue | undefined, y: LimitValue | undefined): LimitValue | undefined => {
    if (x === undefined) return y;
    if (y === undefined) return x;
    return y.value < x.value ? y : x;
  };
  const contextTokens = pick(a.contextTokens, b.contextTokens);
  const inputTokens = pick(a.inputTokens, b.inputTokens);
  const outputTokens = pick(a.outputTokens, b.outputTokens);
  const requestBodyBytes = pick(a.requestBodyBytes, b.requestBodyBytes);
  return {
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(requestBodyBytes !== undefined ? { requestBodyBytes } : {})
  };
}

/** True when any budgeting-relevant limit had to fall back to {@link UNKNOWN_LIMIT_FLOOR}. */
export function limitsAssumed(limits: ModelLimits): boolean {
  return (
    limits.contextTokens === undefined ||
    limits.inputTokens === undefined ||
    limits.outputTokens === undefined
  );
}

/** Resolve limits to concrete numbers, substituting the conservative floor for anything unknown. */
export function effectiveLimits(limits: ModelLimits): {
  readonly contextTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly assumed: boolean;
} {
  return {
    contextTokens: limits.contextTokens?.value ?? UNKNOWN_LIMIT_FLOOR.contextTokens,
    inputTokens:
      limits.inputTokens?.value ?? limits.contextTokens?.value ?? UNKNOWN_LIMIT_FLOOR.inputTokens,
    outputTokens: limits.outputTokens?.value ?? UNKNOWN_LIMIT_FLOOR.outputTokens,
    assumed: limitsAssumed(limits)
  };
}

/** `requestBodyBytes`, merged into the limits declared above (declared last so cited lines keep their numbers). */
export interface ModelLimits {
  /**
   * The most bytes the route accepts in one request body, as a relay or gateway in front of the model enforces it
   * (HTTP 413 above it). The runtime cuts the run's oldest tool results and turns to keep each request under it. When
   * absent, the one-key gateway route takes 1.8 MiB and any other route has none.
   */
  readonly requestBodyBytes?: LimitValue;
}
