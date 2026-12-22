/**
 * Why `omega society run` got no answer: when no member finished because the model calls failed, the report names the
 * cause (the host that was not reached, or the provider's own message) and its fix, not only that the run failed.
 */
import {
  carryModelProviderDefaults,
  keepInternalCallsOnGenerate,
  linkWrappedProviderForDetection,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { maskForDisplay } from "../display-cut.js";

/** A run's model, and the last error a call of it failed with. */
export interface WatchedSocietyModel {
  readonly provider: ModelProvider;
  /** The error of the last call that failed on its own; undefined when none did. A call the run stopped does not count. */
  lastFailure(): { readonly error: unknown } | undefined;
}

/** `inner`, unchanged for its callers, with the last failed call's error kept. */
export function watchSocietyModel(inner: ModelProvider): WatchedSocietyModel {
  let last: { readonly error: unknown } | undefined;
  const note = (error: unknown, request: ModelRequest): void => {
    if (request.signal?.aborted !== true) last = { error };
  };
  const generate: ModelProvider["generate"] = async (request) => {
    try {
      return await inner.generate(request);
    } catch (error) {
      note(error, request);
      throw error;
    }
  };
  const stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    try {
      yield* inner.stream!(request);
    } catch (error) {
      note(error, request);
      throw error;
    }
  };
  const provider = new Proxy(inner, {
    get(target, property) {
      if (property === "generate") return generate;
      if (property === "stream") return target.stream === undefined ? undefined : stream;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  carryModelProviderDefaults(inner, provider);
  return {
    provider: linkWrappedProviderForDetection(keepInternalCallsOnGenerate(inner, provider), inner),
    lastFailure: () => last,
  };
}

/** One line: what a failed model call ran into, and the fix. `spec` is the run's `--model`; `model` the model's name. */
export async function societyModelFailureText(
  error: unknown,
  run: {
    readonly spec: string | undefined;
    readonly model: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<string> {
  const [{ buildOneShotTurnFailure }, { modelNetworkErrorSentence }] = await Promise.all([
    import("../chat/one-shot-turn-failure.js"),
    import("../model-network-error.js"),
  ]);
  const unreachable = modelNetworkErrorSentence(error, run.env);
  if (unreachable !== undefined) return maskForDisplay(unreachable);
  const backend = run.spec?.split(":")[0]?.trim();
  const failure = buildOneShotTurnFailure({
    message: messageWithCause(error),
    model: run.model,
    ...(backend !== undefined && backend !== "" ? { backend } : {}),
  });
  return maskForDisplay(`${failure.cause.detail.replace(/[.\s]+$/u, "")}. ${failure.fix}`);
}

/** The error's message, with the reason Node keeps on the cause of a bare "fetch failed". */
function messageWithCause(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message === "fetch failed" && error.cause instanceof Error
    ? `${error.message}: ${error.cause.message}`
    : error.message;
}
