import type { MemoryEmbedder, MemoryEmbedding, MemoryEmbeddingKind } from "@omega/memory/machinery";
import { parseGenAiServerEndpoint, recordEmbeddingServerEndpoint } from "./trace-context/active-embedding-recorder.js";

/** Per-call admission for text-bearing physical embedding requests, not a factory-wide policy. */
export interface EmbedCallOptions {
  /**
   * Called synchronously after request preparation (including token/signing awaits), immediately
   * before each fetch, including each chunk, Titan invocation and watsonx retry. Throw to refuse.
   * This must be synchronous: an async callback's rejection is not a pre-send decision.
   * Cache hits and empty inputs make no request and therefore do not invoke this hook.
   * The hook does not cancel a request already sent, or gate text-free authentication exchanges.
   */
  readonly beforeSend?: () => void;
}

/**
 * Core's optional third-argument extension; still assignable to @omega/memory's MemoryEmbedder.
 * Core embedding factories return BatchMemoryEmbedder, which extends this surface.
 *
 * Pass admission directly: embedder.embedBatch(texts, kind, { beforeSend: assertAdmitted }).
 * embed/embedMany also accept the same optional third argument on Core's surface.
 * @omega/memory's embedTextsBatched does NOT forward these options; gated callers must call the
 * Core methods directly. Merely casting a third-party embedder to this type does not add a gate.
 * Omitting the options preserves the existing requests, caching and fail-soft provider behavior.
 */
export interface GatedMemoryEmbedder extends MemoryEmbedder {
  embed(text: string, kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): number[] | Promise<number[]>;
  embedMany?(texts: readonly string[], kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): Promise<readonly MemoryEmbedding[]>;
  embedBatch(texts: readonly string[], kind?: MemoryEmbeddingKind, call?: EmbedCallOptions): Promise<number[][]>;
}

/**
 * Module-private membership: only instances this constructor created are refusals. The WeakSet operations and
 * Object.defineProperty are captured when this module evaluates (trust assumption: intrinsics are unmodified at
 * module load, as for Node's primordials), so later pollution cannot break registration.
 */
const sendRefusals = new WeakSet<object>();
const weakSetAdd = WeakSet.prototype.add, weakSetHas = WeakSet.prototype.has;
const defineOwn = Object.defineProperty, applyFn = Reflect.apply;

/** An admission refusal, never a provider failure or a reason to compute lexical fallback. */
export class EmbeddingSendRefusal extends Error {
  constructor(cause: unknown) {
    super("Embedding send refused", { cause });
    // Register BEFORE anything else can throw, then define name as an own data property through a null-prototype
    // descriptor: no inherited name setter, frozen Error.prototype or polluted descriptor field runs or throws
    // (lens EMBED-GATE-R1B-LA-01).
    applyFn(weakSetAdd, sendRefusals, [this]);
    defineOwn(this, "name", { __proto__: null, value: "EmbeddingSendRefusal", writable: true, enumerable: false, configurable: true } as PropertyDescriptor);
  }
}

/**
 * Classification by constructor membership, never by prototype, message or the caller's thrown value. It is total:
 * typeof and WeakSet.has run no trap, so a revoked Proxy or a throwing getPrototypeOf trap cannot escape as an
 * ordinary error into fail-soft degradation, and Object.create(EmbeddingSendRefusal.prototype) is not a refusal
 * (lenses EMBED-GATE-LA-01 / EMBED-GATE-LB-01).
 */
export function isEmbeddingSendRefusal(error: unknown): error is EmbeddingSendRefusal {
  return (typeof error === "object" || typeof error === "function") && error !== null && applyFn(weakSetHas, sendRefusals, [error]) === true;
}

/**
 * Internal transport boundary (not exported by the package index). JavaScript evaluates ALL
 * arguments, including awaits in headers/body, before entering here. There is no await or other
 * request preparation between the hook and fetch. Only hook errors are branded: fetch errors
 * retain their existing fail-soft behavior. Neither hook errors nor their causes are stringified.
 */
export function sendEmbeddingRequest(
  fetchImpl: typeof fetch,
  call: EmbedCallOptions | undefined,
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1]
): ReturnType<typeof fetch> {
  try {
    call?.beforeSend?.();
  } catch (error) {
    throw isEmbeddingSendRefusal(error) ? error : new EmbeddingSendRefusal(error);
  }
  recordEmbeddingServerEndpoint(call, parseGenAiServerEndpoint(input));
  return sameHostFetch(fetchImpl)(input, init);
}
import { sameHostFetch } from "./same-host-fetch.js";
