import {
  carryModelProviderDefaults,
  modelProviderDeclaration,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";

interface EndpointState {
  readonly provider: ModelProvider;
  active: number;
  unhealthyUntil: number;
}

/**
 * Shares one logical model id across several identical OpenAI-compatible endpoints.
 * A request goes to the least-busy healthy endpoint; a transport failure makes that
 * endpoint ineligible briefly and retries the request on another endpoint.
 */
export function createWorkerEndpointPool(
  id: string,
  providers: readonly ModelProvider[],
): ModelProvider {
  if (providers.length < 2) throw new Error("An endpoint pool needs at least two providers.");
  const endpoints: EndpointState[] = providers.map((provider) => ({
    provider,
    active: 0,
    unhealthyUntil: 0,
  }));
  let tieBreaker = 0;

  const choose = (excluded: ReadonlySet<EndpointState>): EndpointState | undefined => {
    const now = Date.now();
    const candidates = endpoints.filter(
      (endpoint) => !excluded.has(endpoint) && endpoint.unhealthyUntil <= now,
    );
    const available =
      candidates.length > 0 ? candidates : endpoints.filter((endpoint) => !excluded.has(endpoint));
    if (available.length === 0) return undefined;
    const start = tieBreaker++ % available.length;
    return [...available.slice(start), ...available.slice(0, start)].reduce((best, endpoint) =>
      endpoint.active < best.active ? endpoint : best,
    );
  };

  const markFailure = (endpoint: EndpointState): void => {
    endpoint.unhealthyUntil = Date.now() + 5_000;
  };

  const runOnEndpoint = async <T>(
    endpoint: EndpointState,
    operation: () => Promise<T>,
  ): Promise<T> => {
    endpoint.active += 1;
    try {
      return await operation();
    } catch (error) {
      markFailure(endpoint);
      throw error;
    } finally {
      endpoint.active -= 1;
    }
  };

  const pooled: ModelProvider = {
    id,
    get supports() {
      return providers[0]!.supports;
    },
    get toolResultMedia() {
      return providers[0]!.toolResultMedia;
    },
    ...(providers[0]!.honorsMaxOutputTokens !== undefined
      ? { honorsMaxOutputTokens: providers[0]!.honorsMaxOutputTokens }
      : {}),
    ...(providers[0]!.hardBudget !== undefined ? { hardBudget: providers[0]!.hardBudget } : {}),
    ...modelProviderDeclaration(providers[0]!),
    ...(providers[0]!.billing !== undefined ? { billing: providers[0]!.billing } : {}),
    ...(providers[0]!.smokeContract !== undefined
      ? { smokeContract: providers[0]!.smokeContract }
      : {}),
    ...(providers[0]!.requestModel !== undefined
      ? { requestModel: providers[0]!.requestModel }
      : {}),
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const attempted = new Set<EndpointState>();
      let lastError: unknown;
      while (attempted.size < endpoints.length) {
        const endpoint = choose(attempted);
        if (endpoint === undefined) break;
        attempted.add(endpoint);
        try {
          return await runOnEndpoint(endpoint, () => endpoint.provider.generate(request));
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError ?? new Error(`All endpoints in model pool ${id} are unavailable.`);
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const attempted = new Set<EndpointState>();
      let lastError: unknown;
      while (attempted.size < endpoints.length) {
        const endpoint = choose(attempted);
        if (endpoint === undefined) break;
        attempted.add(endpoint);
        if (endpoint.provider.stream === undefined) {
          try {
            const response = await runOnEndpoint(endpoint, () =>
              endpoint.provider.generate(request),
            );
            yield { kind: "model.stream.completed", response };
            return;
          } catch (error) {
            lastError = error;
            continue;
          }
        }
        let emitted = false;
        try {
          endpoint.active += 1;
          for await (const event of endpoint.provider.stream(request)) {
            emitted = true;
            yield event;
          }
          return;
        } catch (error) {
          markFailure(endpoint);
          lastError = error;
          if (emitted) throw error;
        } finally {
          endpoint.active -= 1;
        }
      }
      throw lastError ?? new Error(`All endpoints in model pool ${id} are unavailable.`);
    },
  };
  carryModelProviderDefaults(providers[0]!, pooled);
  return pooled;
}

/** Collect repeated endpoint flags, or a comma-separated environment fallback. */
export function workerEndpointUrls(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const fromArgs: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (
      args[index] === "--base-url" &&
      args[index + 1] !== undefined &&
      !args[index + 1]!.startsWith("--")
    ) {
      fromArgs.push(args[index + 1]!);
      index += 1;
    }
  }
  const envUrls = env.OMEGA_MODEL_BASE_URLS ?? env.OMEGA_MODEL_BASE_URL ?? "";
  const raw = fromArgs.length > 0 ? fromArgs : envUrls.split(",");
  return raw.map((url) => url.trim()).filter((url) => url !== "");
}
