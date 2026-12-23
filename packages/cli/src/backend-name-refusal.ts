/**
 * An unknown `--backend` name is a usage error with exit code 2, before any request.
 *
 * `omega run`, `omega web` and `omega mcp serve` take `--backend` (resolved by `resolveBackendProvider`), and an
 * interactive or piped `omega chat` takes it from `--backend` or a saved chat config. A name none of them knows exited
 * 1 ("unknown custom provider", "Unknown model vendor", "Unsupported omega web backend", or the chat's setup card),
 * with no closest name. Each now refuses it with exit code {@link UNKNOWN_PROVIDER_EXIT_CODE}, naming the closest
 * backends and listing every one; a known vendor that is missing a key or a `--model` keeps its own message and code.
 */
import { createProviderFromModel } from "@omega/core";
import { loadCustomProviders } from "./chat/custom-providers.js";
import { chatProviderCatalog, chatProviderCatalogEntryForBackend } from "./chat/provider-catalog.js";
import { overlayBackendUnavailable } from "./connect/model-registry-providers.js";
import { UNKNOWN_PROVIDER_EXIT_CODE, unknownProviderMessage, type KnownProviderName } from "./provider-name-refusal.js";

/** Every backend `--backend` takes: the catalog's (with its aliases), then the custom ones `OMEGA_PROVIDERS_FILE` declares. */
export function chatBackendNames(env: NodeJS.ProcessEnv): KnownProviderName[] {
  const catalog = chatProviderCatalog().map((entry) => ({ name: entry.backend, aliases: entry.aliases }));
  let custom: KnownProviderName[] = [];
  try {
    custom = loadCustomProviders(env).map((definition) => ({ name: definition.id }));
  } catch {
    // An unreadable providers file adds no names; the command's own start reports it.
  }
  return [...catalog, ...custom.filter((entry) => !catalog.some((known) => known.name === entry.name.toLowerCase()))];
}

/**
 * True when `name` is a backend of the chat's: a catalog backend or alias, a custom provider's id, or Bedrock's core route.
 * One that models.json defines but that is not in use counts too: the resolver then says why, where "unknown" would not.
 */
export function isChatBackendName(name: string, env: NodeJS.ProcessEnv): boolean {
  if (chatProviderCatalogEntryForBackend(name) !== undefined) return true;
  const needle = name.trim().toLowerCase();
  if (needle === "bedrock") return true;
  return chatBackendNames(env).some((entry) => entry.name.toLowerCase() === needle) || overlayBackendUnavailable(needle, env) !== undefined;
}

/**
 * True when @omega/core routes `vendor:model` for this vendor (cohere, bedrock, azure, a models.dev provider, ...):
 * building a provider for it fails only on what it lacks, never with `Unknown model vendor`. Nothing is sent.
 */
export function isCoreModelVendor(name: string): boolean {
  try {
    createProviderFromModel(`${name}:probe`, { env: {}, retry: false });
    return true;
  } catch (error) {
    return !/^Unknown model vendor\b/.test(error instanceof Error ? error.message : String(error));
  }
}

/** The hint for a `--backend` given without `--model`: a vendor only @omega/core routes needs the model named. */
export const NATIVE_VENDOR_MODEL_HINT = "A vendor Omega routes natively (cohere, bedrock, azure, ...) also needs --model <id>.";

/**
 * The refusal of a `--backend` name: `<lead> "<name>" <source>, so nothing was run. Closest: ... Known: ...[ <hint>]`, the
 * name shown only when it is a word near a known backend, else `the --backend name given (not shown)`.
 */
export function unknownBackendMessage(input: {
  readonly lead: string;
  readonly typed: string;
  readonly env: NodeJS.ProcessEnv;
  readonly source?: string;
  readonly notShown?: string;
  readonly hint?: string;
}): string {
  return unknownProviderMessage({
    lead: input.lead,
    flag: "--backend",
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.notShown !== undefined ? { notShown: input.notShown } : {}),
    typed: input.typed,
    known: chatBackendNames(input.env),
    ...(input.hint !== undefined ? { hint: input.hint } : {})
  });
}

export { UNKNOWN_PROVIDER_EXIT_CODE };
