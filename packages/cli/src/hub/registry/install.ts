/**
 * `omega hub add hub:p/n[@v]` and `omega hub run hub:p/n[@v]`: only approved versions, only after the
 * bundle verified (registry/verify.ts).
 *
 * `add` resolves, downloads, verifies into the read-only cache, then copies the files into the project
 * as a local `add` does and records the reference, registry, version, digest, bundle hash and tier in
 * `.omega/hub.lock.json`. The project copy is yours to edit and is never re-verified.
 *
 * `run` uses the verified cache, never a project copy: on a cache hit it makes no network request at
 * all; on a miss it resolves and verifies first. Either way it re-digests the cached files before the
 * run and refuses a copy that changed. A copy whose digest still matches but whose other files differ
 * from the ones verified (the entry/ files of an entry with a source folder, which the digest does not
 * cover, or a copy an older CLI made) counts as a miss and is verified again. The trust prompt follows the registry's tier for the publisher
 * (never the manifest's `author.kind`): Official entries run without one, every other tier asks.
 *
 * Both refuse anything on the Hub blocklist (registry/blocklist.ts): `add`, and `run` on a miss,
 * refresh it first; `run` on a hit checks the cached copy, so a removal reaches copies already on
 * disk without adding a request, and refuses when there is no trustworthy cached copy.
 *
 * `add` needs no Omega checkout: an installed CLI verifies and copies an approved version on its own.
 * `run` starts the entry with the checkout's runner (tsx and the Hub preload), so it needs one.
 */
import path from "node:path";
import { catalogEntry } from "@omega/hub";
import { addCommand, type HubAddDelegates, type HubAddOptions } from "../hub-add.js";
import { runEntry, type HubRunIo, type HubRunOptions } from "../hub-run.js";
import type { HubCheckout } from "../hub-runner.js";
import { blockedVerdict, damagedText, loadBlocklist, matchBlocked, missingText, refreshBlocklist, type Blocklist, type BlockQuery } from "./blocklist.js";
import type { RegistryClient } from "./client.js";
import { cacheRoot } from "./config.js";
import { formatRef, type HubRef } from "./refs.js";
import { describeTier, isRefused, resolveVersion, type Resolved } from "./resolve.js";
import { rolloutRefusal } from "./rollout.js";
import { VerifyError, cachedCopy, downloadVerified, lookupCache, recordCache, redigest, treeDigest, type CacheRecord, type CachedCopy } from "./verify.js";

/** What fetching a verified copy needs: the registry, where the cache is, and where to print. */
export interface RegistryFetchIo {
  readonly client: RegistryClient;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
}

export interface RegistryInstallIo extends RegistryFetchIo {
  /** The Omega checkout this CLI runs from, or null for an installed CLI (add only). */
  readonly checkout: HubCheckout | null;
  readonly cwd: string;
}

/** The refusal sentence and exit code when `error` is the rollout's answer; null otherwise. */
function rolloutExit(error: unknown, io: RegistryFetchIo, action: string): number | null {
  const refused = rolloutRefusal(error, { registry: io.client.registry, identified: io.client.identified, env: io.env, action });
  if (!refused) return null;
  io.out(`${refused.message}\n`);
  return refused.code;
}

export const refKey = (ref: HubRef) => `${ref.publisher}/${ref.name}`;

/**
 * The blocklist gate for one command: refuses on a match (exit 1), or with `--allow-removed` and a
 * category other than `security issue` lets the command go on, printing the category once.
 */
export class BlockGate {
  private readonly allowed = new Set<string>();
  constructor(private readonly out: (text: string) => void, private readonly options: { allowRemoved: boolean; action: string; going: string; noOverride?: boolean }) {}

  /** True when the command may go on. */
  pass(list: Blocklist, query: BlockQuery, subject: string): boolean {
    const match = matchBlocked(list, query);
    if (!match) return true;
    const verdict = blockedVerdict(subject, match, this.options);
    const key = `${match.category}|${match.at}`;
    if (!verdict.proceed || !this.allowed.has(key)) this.out(verdict.text);
    if (verdict.proceed) this.allowed.add(key);
    return verdict.proceed;
  }
}

/** Options for fetching into the cache: the gate that refuses blocklisted references, digests and bundle hashes. */
export interface FetchOptions {
  readonly gate: BlockGate;
  /** Finishes a refusal sentence, for example "Nothing was installed or run." */
  readonly action: string;
}

/**
 * Refresh the blocklist, refuse a blocklisted reference, resolve (following a move), refuse a
 * blocklisted version, digest or bundle hash, then download and verify into the cache. Prints why
 * and returns an exit code when it cannot.
 */
export async function fetchIntoCache(ref: HubRef, io: RegistryFetchIo, options: FetchOptions): Promise<{ resolved: Resolved; copy: CachedCopy; blocklist: Blocklist } | number> {
  const refreshed = await refreshBlocklist(io.client, io.env, io.out);
  if ("error" in refreshed) {
    const rollout = rolloutExit(refreshed.cause, io, options.action);
    if (rollout !== null) return rollout;
    io.out(`Refused ${formatRef(ref)}: ${refreshed.error}. ${options.action}\n`);
    return 1;
  }
  const blocklist = refreshed.list;
  if (!options.gate.pass(blocklist, { refs: [refKey(ref)] }, formatRef({ publisher: ref.publisher, name: ref.name }))) return 1;
  const resolved = await resolveVersion(io.client, ref, (text) => io.out(wrapOutside(text, terminalColumns())), { env: io.env, action: options.action });
  if (isRefused(resolved)) {
    io.out(`${resolved.message}\n`);
    return resolved.code;
  }
  if (!options.gate.pass(blocklist, { refs: [refKey(ref), refKey(resolved.ref)], digest: resolved.meta.digest, bundleSha256: resolved.meta.bundleSha256 }, formatRef(resolved.ref))) return 1;
  const cache = cacheRoot(io.env);
  try {
    const copy = await downloadVerified(io.client, resolved.ref, resolved.meta, cache);
    const record: CacheRecord = {
      registry: io.client.registry, ref: refKey(resolved.ref), version: resolved.ref.version, digest: resolved.meta.digest, bundleSha256: resolved.meta.bundleSha256,
      tier: resolved.tier, publisherName: resolved.entry.publisher.displayName ?? resolved.entry.publisher.handle, ...(resolved.meta.disclosure?.summary ? { summary: resolved.meta.disclosure.summary } : {}),
      tree: treeDigest(copy.root)
    };
    recordCache(cache, record, ref.version === undefined || resolved.entry.latestVersion === resolved.ref.version);
    return { resolved, copy, blocklist };
  } catch (error) {
    if (error instanceof VerifyError) {
      io.out(`Refused ${formatRef(resolved.ref)}: ${maskEchoedValue(error.message)}. Nothing was installed or run.\n`);
      return 1;
    }
    const rollout = rolloutExit(error, io, options.action);
    if (rollout !== null) return rollout;
    io.out(`${formatRef(resolved.ref)}: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}

export async function registryAdd(ref: HubRef, options: Omit<HubAddOptions, "lockFields" | "runHint"> & { allowRemoved?: boolean }, io: RegistryInstallIo & { now: () => string; delegates: HubAddDelegates }): Promise<number> {
  const { allowRemoved = false, ...addOptions } = options;
  const action = "Nothing was installed.";
  const fetched = await fetchIntoCache(ref, io, { action, gate: new BlockGate(io.out, { allowRemoved, action, going: "adding it" }) });
  if (typeof fetched === "number") return fetched;
  const { resolved, copy } = fetched;
  const label = formatRef(resolved.ref);
  io.out(`Verified ${label}: bundle sha256 ${resolved.meta.bundleSha256.slice(0, 12)}…, digest ${resolved.meta.digest.slice(0, 19)}…, ${describeTier(resolved.tier)}.\n`);
  const entry = catalogEntry(copy.root, copy.entryDir, copy.manifest);
  const source = { root: copy.root, hubDir: "hub", label, commit: resolved.meta.sourceCommit ?? "" };
  const lockFields = { commit: resolved.meta.sourceCommit ?? null, registry: io.client.registry, version: resolved.ref.version, digest: resolved.meta.digest, bundleSha256: resolved.meta.bundleSha256, tier: resolved.tier };
  const run = `omega hub run ${formatRef({ publisher: resolved.ref.publisher, name: resolved.ref.name })}`;
  const runHint = io.checkout ? run : `${run}, from an Omega checkout's CLI (running an entry needs the checkout's runner; this CLI has none)`;
  return addCommand(entry, source, io.checkout, { ...addOptions, lockFields, runHint }, io);
}

/** The verified copy for `ref` from an earlier command, with no network; null on a miss. */
function cacheHit(ref: HubRef, io: RegistryInstallIo): { record: CacheRecord; copy: CachedCopy } | null {
  const cache = cacheRoot(io.env);
  const record = lookupCache(cache, io.client.registry, ref.version ? `${refKey(ref)}@${ref.version}` : refKey(ref));
  if (!record) return null;
  const copy = cachedCopy(path.join(cache, record.digest.replace(/^sha256:/, "")));
  return copy ? { record, copy } : null;
}

/**
 * The blocklist `run` checks against: the cached copy for this registry, read with no request (a
 * miss has just refreshed it). With none, or one that changed on disk, the run is refused rather
 * than make a request on a cache hit; `omega hub outdated` fetches it again (SPEC §12.2, §13).
 */
function runBlocklist(io: RegistryFetchIo, action: string): Blocklist | null {
  const loaded = loadBlocklist(io.env, io.client.registry);
  if (loaded.state === "ok") return loaded.list;
  io.out(loaded.state === "damaged" ? damagedText(loaded.why, action) : missingText(io.client.registry, action));
  return null;
}

export async function registryRun(ref: HubRef, options: HubRunOptions, io: RegistryInstallIo & { readonly checkout: HubCheckout } & Omit<HubRunIo, "cwd" | "env" | "out">): Promise<number> {
  const action = "It was not run.";
  const gate = new BlockGate(io.out, { allowRemoved: options.allowRemoved ?? false, action, going: "running it" });
  let hit = cacheHit(ref, io);
  // Digest intact but other files not the verified ones: fetch and verify again rather than run them.
  if (hit && redigest(hit.copy) === hit.record.digest && treeDigest(hit.copy.root) !== hit.record.tree) hit = null;
  if (!hit) {
    const fetched = await fetchIntoCache(ref, io, { action, gate });
    if (typeof fetched === "number") return fetched;
    hit = cacheHit(fetched.resolved.ref, io);
    if (!hit) {
      io.out(`The verified copy of ${formatRef(fetched.resolved.ref)} is missing from the cache.\n`);
      return 1;
    }
  }
  const { record, copy } = hit;
  const label = `hub:${record.ref}@${record.version}`;
  if (redigest(copy) !== record.digest) {
    io.out(`The cached copy of ${label} changed since it was verified, so it was not run. Run omega hub add ${label} again to fetch a fresh copy.\n`);
    return 1;
  }
  const blocklist = runBlocklist(io, action);
  if (!blocklist) return 1;
  if (!gate.pass(blocklist, { refs: [refKey(ref), record.ref], digest: record.digest, bundleSha256: record.bundleSha256 }, label)) return 1;
  const question = record.tier === "official" ? undefined : `This runs ${label} by ${consentText(record.publisherName ?? record.ref.split("/")[0]!, CONSENT_NAME_MAX)} (${describeTier(record.tier)}: approved by a Future AGI maintainer, which is not a code audit) on your machine.${record.summary ? ` It says: ${consentText(record.summary)}` : ""} Continue?`;
  const checkout: HubCheckout = { ...io.checkout, repoRoot: copy.root, hubDir: path.join(copy.root, "hub") };
  return runEntry({ dir: copy.entryDir, label: `${label} (verified copy)` }, checkout, options, io, question);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedValue } from "../../environment-variable-name.js";
import { CONSENT_NAME_MAX, consentText, terminalColumns, wrapOutside } from "../../consent-text.js";
