/**
 * Resolve a `hub:` reference to one approved version through the public endpoints only, so nothing a
 * maintainer has not approved can come back: a submission waiting for review has no version and
 * answers 404, a removed entry answers 410 with its tombstone, and a moved one answers 301, which is
 * followed once and reported.
 */
import { RegistryError, RegistryMoved, entryPath, versionPath, type RegistryClient, type RegistryEntry, type RegistryVersion } from "./client.js";
import { VERSION, formatRef, movedRef, type HubRef } from "./refs.js";
import { rolloutRefusal } from "./rollout.js";

export interface Resolved {
  /** The reference after any move, with the version that was resolved. */
  readonly ref: HubRef & { readonly version: string };
  readonly entry: RegistryEntry;
  readonly meta: RegistryVersion;
  readonly tier: RegistryEntry["publisher"]["tier"];
}

export interface Refused {
  readonly code: number;
  readonly message: string;
}

const tierLabel: Record<string, string> = { official: "Official", verified: "Verified publisher", community: "Community reviewed" };
export const describeTier = (tier: string) => tierLabel[tier] ?? tier;

/** Where a refusal is printed: the environment (for the token page) and how its sentence ends. */
export interface RefusalContext {
  readonly env?: NodeJS.ProcessEnv;
  /** For example "Nothing was installed." (default: "Nothing was shown, installed or run."). */
  readonly action?: string;
}

/**
 * What a registry error means for a `hub:` reference, as one sentence and an exit code. A rollout
 * refusal (registry/rollout.ts) comes first: it says the Hub is not open to the caller, never that
 * the reference does not exist.
 */
export function refusal(error: unknown, ref: HubRef, client: Pick<RegistryClient, "registry" | "identified">, context: RefusalContext = {}): Refused {
  const registry = client.registry;
  const rollout = rolloutRefusal(error, { registry, identified: client.identified, env: context.env ?? {}, action: context.action ?? "Nothing was shown, installed or run." });
  if (rollout) return rollout;
  if (error instanceof RegistryError) {
    if (error.status === 404) {
      const what = ref.version ? `${formatRef(ref)} is not an approved version on the Hub at ${registry}` : `there is no ${formatRef(ref)} on the Hub at ${registry}`;
      return { code: 3, message: maskCaughtErrorText(error, `${what}. Only versions a Future AGI maintainer approved can be shown, installed or run; a submission still in review is not one.`) };
    }
    if (error.status === 410) {
      const stone = (error.body.tombstone ?? {}) as { category?: string; at?: string };
      return { code: 1, message: maskCaughtErrorText(error, `${formatRef({ publisher: ref.publisher, name: ref.name })} was removed from the Omega Hub (${stone.category ?? "removed"}${stone.at ? `, ${cutShaped(stone.at, 10, DATE_SHAPE)}` : ""}). Nothing was installed or run.`) };
    }
    return { code: 1, message: maskCaughtErrorText(error, `${error.message}${error.fix ? ` ${error.fix}` : ""}`) };
  }
  return { code: 1, message: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error)) };
}

async function fetchOnce(client: RegistryClient, ref: HubRef): Promise<{ entry: RegistryEntry; meta: RegistryVersion | null }> {
  const entry = await client.json<RegistryEntry>(entryPath(ref.publisher, ref.name));
  if (ref.version === undefined) return { entry, meta: entry.latest };
  return { entry, meta: await client.json<RegistryVersion>(versionPath(ref.publisher, ref.name, ref.version)) };
}

/** Resolve `ref` to an approved (or, by exact version, yanked) version. `out` hears about moves and yanks. */
export async function resolveVersion(client: RegistryClient, ref: HubRef, out: (text: string) => void, context: RefusalContext = {}): Promise<Resolved | Refused> {
  let current = ref;
  for (let hop = 0; ; hop += 1) {
    try {
      const { entry, meta } = await fetchOnce(client, current);
      if (!meta) return { code: 3, message: `${formatRef(current)} has no installable version: every version is yanked. Name an exact version to use a yanked one.` };
      if (!VERSION.test(meta.version)) return { code: 1, message: `the registry answered version "${meta.version}" for ${formatRef(current)}, which is not plain MAJOR.MINOR.PATCH with no leading zeros, so it was not used.` };
      if (meta.status === "removed") return { code: 1, message: `${formatRef(current, meta.version)} was removed from the Omega Hub. Nothing was installed or run.` };
      if (meta.status !== "approved" && meta.status !== "yanked") return { code: 1, message: `${formatRef(current, meta.version)} is ${String(meta.status)}, not an approved version.` };
      if (meta.status === "yanked") out(`Warning: ${formatRef(current, meta.version)} is yanked: ${consentText(meta.yankedReason ?? "no reason given")}. Use a newer version when there is one.\n`);
      return { ref: { publisher: current.publisher, name: current.name, version: meta.version }, entry, meta, tier: entry.publisher.tier };
    } catch (error) {
      if (error instanceof RegistryMoved && hop === 0) {
        const next = movedRef(error.movedTo, current);
        if (!next) return { code: 1, message: maskCaughtErrorText(error, `the registry says ${formatRef(current)} moved to "${error.movedTo}", which is not a reference`) };
        out(`${formatRef({ publisher: current.publisher, name: current.name })} moved to ${maskCaughtErrorText(error, formatRef({ publisher: next.publisher, name: next.name }))}; using the new reference.\n`);
        current = next;
        continue;
      }
      if (error instanceof RegistryMoved) return { code: 1, message: maskCaughtErrorText(error, `${formatRef(current)} moved more than once; ask for ${error.movedTo} directly`) };
      return refusal(error, current, client, context);
    }
  }
}

export const isRefused = (value: Resolved | Refused): value is Refused => "code" in value;

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, DATE_SHAPE } from "../../display-cut.js";
import { consentText } from "../../consent-text.js";
