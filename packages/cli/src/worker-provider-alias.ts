import type { DurableRunWorkerResult, ModelProvider } from "@omega/core";
import { withProviderId } from "./cli-model-providers.js";
import { maskEchoedSpan } from "./environment-variable-name.js";

/**
 * `omega worker`'s providers. The runtime looks a claimed run's provider up by its spec's `model`, and a provider built
 * from `--provider <kind> --model <id>` keeps its default id (`openrouter:<id>`, `omega-gateway`, ...), so a run whose
 * spec names that model failed with "No provider is registered" unless the worker was also given `--provider-id <id>`.
 * With no `--provider-id`, the worker also serves its provider under the model it runs (`--model`, else `OMEGA_MODEL`
 * when `--model` was not passed) and under the model its adapter names in each request, when the adapter says. Both are
 * models this worker really sends, so the alias never serves a run with another model. The echo provider answers
 * whatever model it is asked for and ignores `--model`, so it gets no alias: a spec meant for a real model still fails
 * instead of being served by echo.
 */
export function workerProviders(
  args: readonly string[],
  provider: ModelProvider,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ModelProvider[] {
  const kind = flagValue(args, "--provider") ?? "echo";
  if (kind === "echo" || flagValue(args, "--provider-id") !== undefined) return [provider];
  const configuredModel = args.includes("--model") ? flagValue(args, "--model") : env.OMEGA_MODEL;
  const requestModel = (provider as { readonly requestModel?: unknown }).requestModel;
  const aliases = new Set(
    [configuredModel, typeof requestModel === "string" ? requestModel : undefined]
      .map((model) => model?.trim())
      .filter((model): model is string => model !== undefined && model !== "" && model !== provider.id),
  );
  return [provider, ...[...aliases].map((model) => withProviderId(provider, model).provider)];
}

const MISSING_PROVIDER_RE = /No provider is registered for model '([^'\n]+)'/u;

const MISSING_PROVIDER_SDK_ADVICE_RE =
  /(No provider is registered for model '([^'\n]*)')\. Register a provider matching the agent's model id:[^\n]*?no providers are given\./gu;

const ECHO_WORKER_PROVIDER_ID_ADVICE_RE =
  /(No provider is registered for model '([^'\n:]*)')\. Pass --provider-id [^\n]+? on omega worker,/gu;

/**
 * Rewrites any SDK missing-provider advice (`providers: [model]`, `registry.register(model)`) on a drained run error
 * into worker and queue CLI flags (`--model`, `--provider-id`, `--backend`). For an `echo` worker (which ignores
 * `--provider-id`), replaces `Pass --provider-id <model> on omega worker` with `--provider <kind> --model <model>`.
 * Other errors pass through unchanged.
 */
export function workerRunErrorText(error: string, providerId?: string): string {
  const withoutSdk = error.replace(
    MISSING_PROVIDER_SDK_ADVICE_RE,
    (_match, lead: string, model: string) =>
      providerId === "echo"
        ? `${lead}. Start omega worker with --provider <kind> --model ${model}, or queue the run with --backend <vendor> --model <a model this worker serves>.`
        : `${lead}. Start omega worker with --provider <kind> --model ${model} (or add --provider-id ${model} when its --model already is that model), or queue the run with --backend <vendor> --model <a model this worker serves>.`,
  );
  if (providerId !== "echo") return withoutSdk;
  return withoutSdk.replace(
    ECHO_WORKER_PROVIDER_ID_ADVICE_RE,
    (_match, lead: string, model: string) =>
      `${lead}. Start omega worker with --provider <kind> --model ${model},`,
  );
}

/** Local worker result with each run error normalized through `workerRunErrorText` for text and `--json` output. */
export function withWorkerRunAdvice(
  result: DurableRunWorkerResult,
  providerId?: string,
): DurableRunWorkerResult {
  return {
    ...result,
    runs: result.runs.map((run) =>
      typeof run.error === "string" && run.error !== ""
        ? { ...run, error: workerRunErrorText(run.error, providerId) }
        : run,
    ),
  };
}

/** Remote `--server` worker result with each run error normalized through `workerRunErrorText` for text and `--json` output. */
export function withRemoteWorkerRunAdvice<
  T extends { readonly runs: ReadonlyArray<{ readonly error?: unknown }> },
>(result: T): T {
  return {
    ...result,
    runs: result.runs.map((run) =>
      typeof run.error === "string" && run.error !== ""
        ? { ...run, error: workerRunErrorText(run.error) }
        : run,
    ),
  };
}

/**
 * One hint per model a drained run failed on for want of a provider: the flags that give it one. Printed under the run
 * list of `omega worker`'s text output; the JSON output is unchanged.
 *
 * A plain model id is served by `--provider <kind> --model <id>` (the alias above; a vendor kind also registers its own
 * `vendor:id`). A `vendor:model` id is not: `--model` would hand the prefix to the vendor and the anthropic and
 * chat-completions kinds never register under it, so it needs `--provider-id <id>`, which every kind but echo reads.
 * Adding `--provider-id` to this worker is offered only when it is not echo, which never reads it.
 */
export function workerMissingProviderHints(
  runs: ReadonlyArray<{ readonly error?: unknown }>,
  providerId: string,
): string[] {
  const models = new Set<string>();
  for (const run of runs) {
    const error = Object.hasOwn(run, "error") && typeof run.error === "string" ? run.error : "";
    const model = MISSING_PROVIDER_RE.exec(error)?.[1];
    if (model !== undefined) models.add(model);
  }
  return [...models].map((model) => {
    const shown = maskEchoedSpan(model);
    const word = /^[A-Za-z0-9._:/@-]+$/u.test(shown) ? shown : JSON.stringify(shown);
    const start = `Hint: no provider serves model '${shown}'. Start omega worker with --provider <kind> ${model.includes(":") ? "--provider-id" : "--model"} ${word}`;
    return providerId === "echo"
      ? `${start}.`
      : `${start}, or add --provider-id ${word} to serve it with this worker's provider.`;
  });
}

/** The value after `flag`, unless it is missing or is the next flag. */
function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}
