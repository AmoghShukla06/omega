/** A provider that is `inner` for everything but its calls, which go through the caller's own functions. */
import {
  carryModelProviderDefaults,
  keepInternalCallsOnGenerate,
  linkWrappedProviderForDetection,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";

export interface ModelCalls {
  readonly generate: ModelProvider["generate"];
  /** Used only when `inner` streams, so a caller still sees whether the model can. */
  readonly stream: (request: ModelRequest) => AsyncIterable<ModelStreamEvent>;
}

export function wrapModelCalls(inner: ModelProvider, calls: ModelCalls): ModelProvider {
  const provider = new Proxy(inner, {
    get(target, property) {
      if (property === "generate") return calls.generate;
      if (property === "stream") return target.stream === undefined ? undefined : calls.stream;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  carryModelProviderDefaults(inner, provider);
  return linkWrappedProviderForDetection(keepInternalCallsOnGenerate(inner, provider), inner);
}
