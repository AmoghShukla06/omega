/**
 * `--model <provider>/<model>` and `--model <provider>:<model>` for a provider the user added (`omega providers add`,
 * models.json, or providers.json).
 *
 * The registry that reads `openai/gpt-5-mini` knows only Omega's own vendors, so the id of an added provider read as
 * part of a model name: the launch was refused as naming no backend, or the whole text was sent to whichever backend
 * was saved. {@link addedProviderModelArgs} turns such a launch into the `--backend <provider> --model <model>` it
 * means, the one form every surface already reads, as `/model <provider>/<model>` does inside a chat.
 */
import {
  chatProviderBackendId,
  chatProviderCatalogEntryForBackend,
} from "./provider-catalog-data.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { loadModelRegistry, overlayModelsForVendor } from "../connect/model-registry-overlay.js";
import { catalogModelIdsForVendor } from "../connect/models-dev.js";
import { valueAfter } from "./utils.js";

interface AddedProvider {
  readonly id: string;
  /** The model ids it lists; empty for a provider with no models yet. */
  readonly models: readonly string[];
  readonly defaultModel?: string;
}

/** Backends that take `<vendor>/<model>` as their own model ids, so a slash there names no provider of the user's. */
const VENDOR_SLASH_MODEL_BACKENDS: ReadonlySet<string> = new Set(["openrouter", "gateway"]);

/** Every provider the user added that a chat can use. An unreadable file adds none; the chat's own start reports it. */
export function addedProviders(env: NodeJS.ProcessEnv): readonly AddedProvider[] {
  try {
    return loadCustomProviders(env);
  } catch {
    return [];
  }
}

/**
 * The added provider `name` is the id of. One the user's own models.json declares but that has no models counts, so the
 * launch reaches it and says what it lacks; one from a project file counts only once that directory is trusted.
 */
function addedProviderNamed(name: string, env: NodeJS.ProcessEnv): AddedProvider | undefined {
  if (chatProviderCatalogEntryForBackend(name) !== undefined) return undefined;
  const wanted = name.toLowerCase();
  const usable = addedProviders(env).find((provider) => provider.id.toLowerCase() === wanted);
  if (usable !== undefined) return usable;
  try {
    const declared = loadModelRegistry({ env }).providers.find(
      (provider) => provider.layer === "global" && provider.id === wanted,
    );
    return declared !== undefined ? { id: declared.id, models: [] } : undefined;
  } catch {
    return undefined;
  }
}

function providerLists(provider: AddedProvider, model: string): boolean {
  return provider.defaultModel === model || provider.models.includes(model);
}

/** True when `backend`, one of Omega's own or a provider the user added, has `model` word for word among its model ids. */
function backendLists(backend: string, model: string, env: NodeJS.ProcessEnv): boolean {
  const own = chatProviderCatalogEntryForBackend(backend);
  if (own === undefined) {
    const added = addedProviderNamed(backend, env);
    return added !== undefined && providerLists(added, model);
  }
  return (
    own.defaultModel === model ||
    catalogModelIdsForVendor(own.backend).includes(model) ||
    overlayModelsForVendor(own.backend, loadModelRegistry({ env })).some(({ id }) => id === model)
  );
}

/**
 * The launch arguments with an added provider's id taken off the front of `--model` and given as `--backend`. The
 * arguments come back unchanged when:
 *
 * - `--model` does not start with an added provider's id and `/` or `:`, or names no model after it;
 * - `--backend` names another provider, or a provider is given as `--backend=<name>`, a form chat does not read: that
 *   flag alone says where the text may go;
 * - the backend in force lists the whole text as one of its model ids, as a proxy that serves `other/model` does, and
 *   as Omega's own vendors do whose ids start with an organization (`meta-llama/...` on together);
 * - `--backend`, or the backend saved with this same model, already names the provider and it does not list the rest:
 *   the prefix is then part of the model's own id, as in a saved `moonshotai/Kimi-K2` on a provider named `moonshotai`;
 * - only a saved backend is in force (`saved`) and it takes `<vendor>/<model>` as model ids.
 *
 * Otherwise the provider named in `--model` is used over a saved backend, as `--model openai:<model>` is.
 *
 * A launch comes through here more than once (the full-screen chat applies the config, then its start does), and the
 * second time a saved or split-off backend reads as typed. The result is therefore one this function leaves as it is.
 */
export function addedProviderModelArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  saved: { readonly backend?: string; readonly model?: string } = {},
): readonly string[] {
  if (args.some((arg) => arg.startsWith("--backend="))) return args;
  const model = valueAfter(args, "--model")?.trim();
  const match = model === undefined ? null : /^([^/:\s]+)([/:])(\S.*)$/u.exec(model);
  if (match === null) return args;
  const provider = addedProviderNamed(match[1]!, env);
  if (provider === undefined) return args;
  const flagged = args.includes("--backend");
  const inForce = (flagged ? valueAfter(args, "--backend") : saved.backend)?.trim();
  const inForceIsNamed = inForce?.toLowerCase() === provider.id.toLowerCase();
  if (flagged && !inForceIsNamed) return args;
  if (
    inForce !== undefined &&
    !flagged &&
    match[2] === "/" &&
    VENDOR_SLASH_MODEL_BACKENDS.has(chatProviderBackendId(inForce))
  )
    return args;
  if (inForce !== undefined && backendLists(inForce, model!, env)) return args;
  const rest = match[3]!;
  const isOwnId = flagged || (inForceIsNamed && saved.model === model);
  if (isOwnId && !providerLists(provider, rest)) return args;
  const out = [...args];
  out[args.indexOf("--model") + 1] = withoutRepeatedPrefix(provider, rest);
  return flagged ? out : [...out, "--backend", provider.id];
}

/** `model` as `--backend <provider> --model <model>` runs it: a repeated prefix comes off before a model it lists. */
function withoutRepeatedPrefix(provider: AddedProvider, model: string): string {
  if (providerLists(provider, model)) return model;
  const id = provider.id.toLowerCase();
  const repeated = [`${id}/`, `${id}:`].some((prefix) => model.toLowerCase().startsWith(prefix));
  const rest = model.slice(id.length + 1);
  return repeated && providerLists(provider, rest) ? rest : model;
}

/**
 * How to run `model` on a provider the user added, for a launch that named no backend: the providers that list it when
 * there are any, else every one. Undefined when none was added.
 */
export function addedProviderChoices(
  model: string | undefined,
  env: NodeJS.ProcessEnv,
): { readonly ids: readonly string[]; readonly listsModel: boolean } | undefined {
  const providers = addedProviders(env);
  if (providers.length === 0) return undefined;
  const listing =
    model === undefined ? [] : providers.filter((provider) => provider.models.includes(model));
  return {
    ids: (listing.length > 0 ? listing : providers).map((provider) => provider.id),
    listsModel: listing.length > 0,
  };
}

/**
 * What a launch that names no backend says about the providers the user added, with the command that uses the first:
 * they are connected, so "no model is connected" would be false. `flags` follow the backend in that command. Undefined
 * when none was added.
 */
export function addedProviderHint(flags: string, env: NodeJS.ProcessEnv): string | undefined {
  const ids = addedProviderChoices(undefined, env)?.ids;
  if (ids === undefined) return undefined;
  const named = ids.length === 1 ? `the provider ${ids[0]}` : `providers (${shortList(ids)})`;
  return `You added ${named}: run \`omega chat --backend ${ids[0]}${flags}\` to use ${ids.length === 1 ? "it" : "the first"}.`;
}

function shortList(ids: readonly string[]): string {
  return ids.length <= 5
    ? ids.join(", ")
    : `${ids.slice(0, 5).join(", ")} and ${ids.length - 5} more`;
}
