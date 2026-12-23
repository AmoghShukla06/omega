/**
 * Usage-counting provider wrapper (Phase Z — society turns were dropping cost/usage so the HUD froze).
 *
 * The society engine runs many member calls through one provider, but `SocietyResult` carries no usage, so a
 * society turn never moved the chat's token/cost HUD (a normal turn does, via the run output's aggregated usage).
 * Rather than thread a `usage` field through every core layer (member → node → tree → run-society), we wrap the
 * provider the society uses and SUM the usage every member/synthesis call reports. Cli-only, additive, no core
 * change: the wrapper forwards `generate`/`stream` verbatim and only accumulates `response.usage`.
 */
import {
  keepInternalCallsOnGenerate,
  projectModelRequestForProviderToolResultMedia,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelUsage
} from "@omega/core";
import { ModelCallAccount } from "../chat/model-call-account.js";

export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface UsageCountingProvider extends ModelProvider {
  /** Cumulative usage summed across every call made through this wrapper so far. */
  totals(): UsageTotals;
}

/**
 * Told about each call a counting provider finished: the usage the call reported (`undefined` when it reported
 * none) and the request it was made for (its `agent` names who asked). A society usage ledger attributes the
 * call from it (`society-usage-ledger.ts`).
 */
export type UsageCallObserver = (usage: ModelUsage | undefined, request: ModelRequest, response?: ModelResponse) => void;

/**
 * Wrap a provider so every `generate`/`stream` call's reported usage is accumulated (totals() to read it).
 *
 * @param onCall - Optional observer of each finished call (a streamed call finishes at its completed event).
 * @param beforeCall - Optional check run before each call is sent; it may throw to refuse the call.
 * @param options - `countsCalls: false` for a wrapper that only watches calls another one counts. Otherwise a call made
 *   through this wrapper is counted here and in no enclosing chat turn, with any attempt that reported usage and was
 *   sent again.
 */
export function createUsageCountingProvider(
  inner: ModelProvider,
  onCall?: UsageCallObserver,
  beforeCall?: (request: ModelRequest) => void,
  onError?: (request: ModelRequest, error: unknown) => void,
  options: { readonly countsCalls?: boolean } = {}
): UsageCountingProvider {
  let inputTokens = 0;
  let outputTokens = 0;
  const add = (usage: ModelUsage | undefined, request: ModelRequest, response?: ModelResponse): void => {
    onCall?.(usage, request, response);
    if (usage === undefined) { return; }
    inputTokens += usage.inputTokens ?? 0;
    outputTokens += usage.outputTokens ?? 0;
  };
  const openAccount = (): ModelCallAccount | undefined => options.countsCalls === false ? undefined : new ModelCallAccount();
  // What the attempts of a call that failed or was stopped had already spent.
  const addSpent = (account: ModelCallAccount | undefined, request: ModelRequest): void => {
    const spent = account?.usage();
    if (spent !== undefined) add(spent, request);
    account?.close();
  };
  const wrapped: UsageCountingProvider = {
    // A getter, so a wrapped dynamic chat provider keeps naming the model the chat switched to.
    get id() { return inner.id; },
    get supports() { return inner.supports; },
    get toolResultMedia() { return inner.toolResultMedia; },
    async generate(request) {
      beforeCall?.(request);
      const account = openAccount();
      const send = () => inner.generate(projectModelRequestForProviderToolResultMedia(inner, request));
      let response: ModelResponse;
      try {
        response = await (account === undefined ? send() : account.run(send));
      } catch (error) {
        addSpent(account, request);
        onError?.(request, error);
        throw error;
      }
      add(account?.usage() ?? response.usage, request, response);
      account?.close();
      return response;
    },
    totals() {
      return { inputTokens, outputTokens };
    }
  };
  // Only expose `stream` when the inner provider does (preserve capability detection).
  if (inner.stream !== undefined) {
    const innerStream = inner.stream.bind(inner);
    (wrapped as { stream?: ModelProvider["stream"] }).stream = async function* (request): AsyncIterable<ModelStreamEvent> {
      beforeCall?.(request);
      const physicalRequest = projectModelRequestForProviderToolResultMedia(inner, request);
      const account = openAccount();
      const open = () => innerStream(physicalRequest);
      let completed = false;
      let failure: { readonly error: unknown } | undefined;
      try {
        for await (const event of account === undefined ? open() : account.read(open)) {
          if (event.kind === "model.stream.completed") {
            completed = true;
            add(account?.usage() ?? event.response?.usage, request, event.response);
            account?.close();
          }
          yield event;
        }
      } catch (error) {
        failure = { error };
        throw error;
      } finally {
        if (!completed) {
          addSpent(account, request);
          onError?.(request, failure === undefined ? new Error("model stream ended before completion") : failure.error);
        }
      }
    };
  }
  // Route presence and identity follow the inner provider on every observation. In particular,
  // do not install an undefined-valued route or snapshot a route before a provider switch.
  // The mark goes on the proxy itself: that is the object internal calls are made through.
  return keepInternalCallsOnGenerate(inner, new Proxy(wrapped, {
    get(target, property, receiver) {
      return property === "route" ? inner.route : Reflect.get(target, property, receiver);
    },
    has(target, property) {
      return property === "route" ? inner.route !== undefined : Reflect.has(target, property);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      return inner.route === undefined ? keys : [...keys, "route"];
    },
    getOwnPropertyDescriptor(target, property) {
      if (property !== "route") return Reflect.getOwnPropertyDescriptor(target, property);
      const route = inner.route;
      return route === undefined ? undefined : { configurable: true, enumerable: true, value: route, writable: false };
    },
  }));
}
