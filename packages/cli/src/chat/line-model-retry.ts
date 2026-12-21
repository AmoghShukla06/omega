/**
 * The model retry of line and headless chat (`omega chat`, `omega chat --json "<prompt>"`).
 *
 * The TUI sends every model call through Omega's client retry (live-controller.ts), but line mode used the provider
 * as the backend built it. A custom provider (`--backend <id>` from models.json, such as a local proxy) is built
 * without one, so a dropped connection ("fetch failed") either failed the turn or, early in a turn, started the
 * whole turn again from the prompt. With this wrapper the one model call is sent again, after a growing wait, when
 * the other side closed the request before any answer, refused the connect, or cut an answer before any output. Up
 * to 6 resends ride out a proxy restart of about half a minute, as the gateway chat provider does
 * (gateway-billed-cost.ts). Every replay veto of the wrapper still applies. A provider that already retries (vendor
 * and gateway providers) keeps its own policy, and `--max-retries 0` or `OMEGA_MODEL_RETRY=off` turn it off.
 */
import { createRetryingModelProvider, isRetryingModelProvider, modelRetryEnabled, withRefusedRetry, type ModelProvider, type ModelRetryOptions } from "@omega/core";
import { resolveExplicitMaxRetries } from "./retry-policy.js";

const LINE_MODEL_RESENDS = 6;

export function withChatLineModelRetry(
  provider: ModelProvider,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  options: Pick<ModelRetryOptions, "sleep"> = {}
): ModelProvider {
  if (isRetryingModelProvider(provider) || resolveExplicitMaxRetries(args) === 0 || !modelRetryEnabled(env.OMEGA_MODEL_RETRY, true)) {
    return provider;
  }
  return createRetryingModelProvider(provider, withRefusedRetry({
    maxRetries: LINE_MODEL_RESENDS,
    jitter: "full",
    resendStreamCutBeforeOutput: true,
    resendGatewayErrorStatus: true,
    connectionBackoff: { maxResends: LINE_MODEL_RESENDS },
    ...options
  }));
}
