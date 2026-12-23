import { carryModelProviderDefaults, createRetryingModelProvider, isRetryingModelProvider, modelRetryEnabled, withRefusedRetry, type ModelProvider } from "@omega/core";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { chatProviderVendor } from "./chat/provider-catalog.js";
import { coreRouteProvider } from "./run-spec-file.js";
import { valueAfter } from "./chat/utils.js";
import { parseMaxOutputTokens, withMaxOutputTokens } from "./cli-model-providers.js";
import { overlayBackendUnavailable } from "./connect/model-registry-providers.js"; import { NATIVE_VENDOR_MODEL_HINT, UNKNOWN_PROVIDER_EXIT_CODE, isChatBackendName, isCoreModelVendor, unknownBackendMessage } from "./backend-name-refusal.js";
import { UnknownProviderNameError } from "./provider-name-refusal.js";
import { resolveExplicitMaxRetries } from "./chat/retry-policy.js";
/**
 * The provider a `--backend <vendor> [--model <id>]` pair names, or the reason there is none. `exitCode` is set (2, a usage
 * error) when the name is one no command knows, none follows `--backend` or the managed policy refuses the model; else unset.
 */
export type BackendProviderResolution =
  | { readonly ok: true; readonly provider: ModelProvider; readonly model?: string }
  | { readonly ok: false; readonly message: string; readonly exitCode?: typeof UNKNOWN_PROVIDER_EXIT_CODE };

/** How a command words its refusal of a `--backend` name: `no backend` (run, mcp serve) or its own lead (web). */
export interface BackendProviderOptions {
  readonly unknownLead?: string;
}

/**
 * One resolution of `--backend` for every command that takes it (`omega run`, `omega web`,
 * `omega mcp serve`, `omega worker`): the vendors `omega chat` knows (the connect store, Vertex, a
 * gateway), then @omega/core's own `vendor:model` routes (cohere, bedrock, azure, ...) when `--model`
 * names the model. A vendor the chat resolver knows keeps its own message, so a missing key is never
 * turned into an unauthenticated call.
 */
export async function resolveBackendProvider(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: BackendProviderOptions = {}
): Promise<BackendProviderResolution> {
  const missing = missingBackendValue(args) ?? badMaxRetries(args);
  if (missing !== undefined) return { ok: false, message: missing, exitCode: UNKNOWN_PROVIDER_EXIT_CODE }; // 2: no name after --backend
  const cap = parseMaxOutputTokens(valueAfter(args, "--max-output-tokens"));
  if (!cap.ok) return { ok: false, message: cap.message };
  const resolution = await resolveUncapped(args, env, options);
  if (!resolution.ok) return resolution;
  const refusal = resolvedModelRefusal(env, resolution, { backend: valueAfter(args, "--backend"), model: valueAfter(args, "--model") });
  if (refusal !== undefined) return { ok: false, message: refusal, exitCode: UNKNOWN_PROVIDER_EXIT_CODE };
  const retrying = wrapCliModelRetry(resolution.provider, env, resolveExplicitMaxRetries(args)); // under the cap, which hides that a provider retries
  return { ...resolution, provider: cap.tokens !== undefined ? withMaxOutputTokens(retrying, cap.tokens) : retrying };
}

async function resolveUncapped(args: readonly string[], env: NodeJS.ProcessEnv, options: BackendProviderOptions): Promise<BackendProviderResolution> {
  const resolved = await resolveChatBackend({ env }, args);
  if (resolved.ok) return { ok: true, provider: resolved.provider, ...(resolved.model !== undefined ? { model: resolved.model } : {}) };
  const backend = valueAfter(args, "--backend");
  if ((/^unknown custom provider:/i.test(resolved.message) || builtInVendorStandsIn(backend, resolved.message, env)) && chatProviderVendor(backend) === undefined) {
    // A name neither the chat nor @omega/core knows is refused here, before any key is read or request sent.
    if (backend !== undefined && !isChatBackendName(backend, env) && !isCoreModelVendor(backend)) {
      const hint = valueAfter(args, "--model") === undefined ? NATIVE_VENDOR_MODEL_HINT : undefined;
      const message = unknownBackendMessage({ lead: options.unknownLead ?? "no backend", typed: backend, env, ...(hint !== undefined ? { hint } : {}) });
      return { ok: false, message, exitCode: UNKNOWN_PROVIDER_EXIT_CODE };
    }
    const core = coreRouteProvider(backend, valueAfter(args, "--model"), env, { maxRetries: resolveExplicitMaxRetries(args) });
    return "provider" in core ? { ok: true, provider: core.provider } : { ok: false, message: core.reason };
  }
  return { ok: false, message: resolved.message };
}

/**
 * Why `--backend` names no vendor, or undefined when it names one (or is absent). A blank value or a flag in its place would
 * otherwise read as "no backend" and the command would answer with the echo model; a flag there is not repeated.
 */
export function missingBackendValue(args: readonly string[]): string | undefined {
  const index = args.indexOf("--backend");
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value !== undefined && value.trim() !== "" && !value.startsWith("-")) return undefined;
  return `--backend needs a vendor, such as openai, anthropic, vertex or ollama (got ${value === undefined ? "nothing" : value.trim() === "" ? "an empty name" : "another flag, not shown"}).`;
}

/** A refused `--backend` name as an error `runMain` (or the command's own catch) maps to exit code 2. */
export function unknownBackendError(message: string): UnknownProviderNameError {
  return new UnknownProviderNameError(message);
}

/** The exit code of a command whose `--backend` provider could not be built: 2 for a refused name or model, else 1. */
export function backendRefusalExitCode(error: unknown): 1 | 2 {
  return error instanceof UnknownProviderNameError || isOmegaCliUsageError(error) ? UNKNOWN_PROVIDER_EXIT_CODE : 1;
}

/** Wraps a CLI-resolved provider in a single jittered retrying layer (honoring Retry-After on 429) while preserving provider defaults. `maxRetries` replaces the default of 6; 0 adds no layer. */
export function wrapCliModelRetry(provider: ModelProvider, env: NodeJS.ProcessEnv, maxRetries = 6): ModelProvider {
  if (provider.id === "echo" || isRetryingModelProvider(provider)) return provider;
  if (maxRetries === 0 || !modelRetryEnabled(env.OMEGA_MODEL_RETRY, true)) return provider;
  const wrapped = createRetryingModelProvider(provider, withRefusedRetry({ maxRetries, jitter: "full" }));
  carryModelProviderDefaults(provider, wrapped);
  return wrapped;
}

/** Why a given `--max-retries` is no retry count, or undefined when it is one (or is absent): it must not fall back to the default in silence. */
function badMaxRetries(args: readonly string[]): string | undefined {
  if (!args.includes("--max-retries") || resolveExplicitMaxRetries(args) !== undefined) return undefined;
  return "--max-retries needs a whole number from 0 up (0 turns the retry off).";
}

/**
 * Whether `backend` was refused for a models.json entry that is not in use although @omega/core routes a vendor of that
 * name (cohere, bedrock, ...): such an entry never takes the vendor out of service. One line on stderr says which is used.
 */
function builtInVendorStandsIn(backend: string | undefined, refusal: string, env: NodeJS.ProcessEnv): boolean {
  if (backend === undefined || !isCoreModelVendor(backend) || overlayBackendUnavailable(backend, env) !== refusal) return false;
  process.stderr.write(`omega: ${refusal}. Using the built-in ${backend.trim()} instead.\n`);
  return true;
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isOmegaCliUsageError } from "./cli-strict-flags.js";
import { resolvedModelRefusal } from "./model-policy.js";
