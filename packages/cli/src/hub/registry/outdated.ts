/**
 * `omega hub outdated [--fix]`: for each `hub:` entry in the project's `.omega/hub.lock.json`, ask
 * the registry it came from what changed since it was added (SPEC §3.3, §12.2):
 *   - a newer approved version (reported, never installed);
 *   - the locked version was yanked;
 *   - the entry was removed, or the locked version, its digest or its bundle hash is on the
 *     blocklist (the blocklist is refreshed first, so `run` on a cache hit checks a fresh copy);
 *   - the entry moved to another reference.
 * It exits 1 when anything is yanked, removed or blocklisted, or could not be checked. `--fix` only
 * rewrites moved references in the lock; it never upgrades and never touches a copied folder.
 * Every request is a public read that carries nothing but the path, except that during the Hub's
 * rollout a refused anonymous read is asked again with your Hub token (registry/client.ts,
 * registry/rollout.ts), and only where resolveToken allows (registry/config.ts): the registry this
 * command uses (`--registry`, `OMEGA_HUB_REGISTRY`, the login or the default) may see your token; a
 * registry named only in the lock is asked anonymously unless you logged in to that very registry.
 * A lock is a file anyone can commit to a repository you clone, so it never chooses where a token goes.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { matchBlocked, refreshBlocklist, type Blocklist } from "./blocklist.js";
import { NOT_ADMITTED, RegistryClient, RegistryError, RegistryMoved, entryPath, versionPath, type RegistryEntry, type RegistryVersion } from "./client.js";
import { normalizeRegistry, resolveToken } from "./config.js";
import { rolloutRefusal } from "./rollout.js";
import { compareVersions, formatRef, parseHubRef, type HubRef } from "./refs.js";

export interface OutdatedIo {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
  readonly fetch: typeof fetch;
  /** The registry this command uses (resolveRegistry), and the one for lock entries that do not name one. */
  readonly registry: string;
}

interface LockEntry {
  readonly source?: unknown;
  readonly registry?: unknown;
  readonly version?: unknown;
  readonly digest?: unknown;
  readonly bundleSha256?: unknown;
}

interface Report {
  readonly id: string;
  readonly ref: HubRef & { version: string };
  notes: string[];
  bad: boolean;
  movedTo?: string;
}

/** The nearest `.omega/hub.lock.json` at or above `cwd`. */
function findLock(cwd: string): string | null {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const lock = path.join(dir, ".omega", "hub.lock.json");
    if (existsSync(lock)) return lock;
    if (path.dirname(dir) === dir) return null;
  }
}

const str = (value: unknown) => (typeof value === "string" ? value : undefined);

/**
 * Why nothing from `registry` was checked, when the rollout refused it; null for any other error.
 * A registry only the lock names was asked without your token, so the sentence says that, and never
 * offers to sign in to it or to set a token for it: the lock may come from someone else.
 */
function refusedText(error: unknown, registry: string, client: RegistryClient, context: { io: OutdatedIo; lock: string; ids: string[] }): string | null {
  const { io, lock, ids } = context;
  const action = `Nothing from ${registry} was checked.`;
  if (registry !== io.registry && !client.identified && error instanceof RegistryError && error.code === NOT_ADMITTED) {
    return `${registry} is named in ${lock} (for ${ids.join(", ")}), not chosen by you, so it was asked without your Hub token, and during the Hub's rollout it answers only signed-in members. ${action} Your Hub token goes only to the registry you choose (--registry, OMEGA_HUB_REGISTRY or your login, now ${io.registry}). If you trust ${registry}, check it with omega hub outdated --registry ${registry}.`;
  }
  return rolloutRefusal(error, { registry, identified: client.identified, env: io.env, action })?.message ?? null;
}

/** The entry at `ref`, following one move (reported in `report`); null when it is gone. */
async function currentEntry(client: RegistryClient, report: Report, list: Blocklist): Promise<{ ref: HubRef; entry: RegistryEntry } | null> {
  let ref: HubRef = report.ref;
  for (let hop = 0; hop < 2; hop += 1) {
    try {
      return { ref, entry: await client.json<RegistryEntry>(entryPath(ref.publisher, ref.name)) };
    } catch (error) {
      if (error instanceof RegistryMoved && hop === 0) {
        const moved = parseHubRef(`hub:${error.movedTo}`);
        if (!moved) throw new Error(`the registry says it moved to "${error.movedTo}", which is not a reference`);
        report.movedTo = error.movedTo;
        report.notes.push(`moved to ${formatRef(moved)}`);
        const blocked = matchBlocked(list, { refs: [error.movedTo] });
        if (blocked) {
          report.bad = true;
          report.notes.push(`removed from the Omega Hub (${blocked.category}, ${cutShaped(blocked.at, 10, DATE_SHAPE)}; blocklisted)`);
          return null;
        }
        ref = moved;
        continue;
      }
      if (error instanceof RegistryError && (error.status === 410 || (error.status === 404 && error.code !== NOT_ADMITTED))) {
        report.bad = true;
        const stone = (error.body.tombstone ?? {}) as { category?: string; at?: string };
        report.notes.push(error.status === 410 ? `removed from the Omega Hub (${stone.category ?? "removed"}${stone.at ? `, ${cutShaped(stone.at, 10, DATE_SHAPE)}` : ""})` : "no longer on the registry");
        return null;
      }
      throw error;
    }
  }
  throw new Error("it moved more than once");
}

async function checkOne(client: RegistryClient, report: Report, list: Blocklist, lock: LockEntry): Promise<void> {
  const blocked = matchBlocked(list, { refs: [`${report.ref.publisher}/${report.ref.name}`], digest: str(lock.digest) ?? null, bundleSha256: str(lock.bundleSha256) ?? null });
  if (blocked) {
    report.bad = true;
    report.notes.push(`removed from the Omega Hub (${blocked.category}, ${cutShaped(blocked.at, 10, DATE_SHAPE)}; blocklisted by ${blocked.by})`);
    return;
  }
  const current = await currentEntry(client, report, list);
  if (!current) return;
  const latest = current.entry.latestVersion;
  if (latest && compareVersions(latest, report.ref.version) > 0) report.notes.push(`newer version ${latest} (not installed; omega hub add ${formatRef(current.ref, latest)})`);
  try {
    const meta = await client.json<RegistryVersion>(versionPath(current.ref.publisher, current.ref.name, report.ref.version));
    if (meta.status === "yanked") {
      report.bad = true;
      report.notes.push(`yanked: ${meta.yankedReason ?? "no reason given"}`);
    } else if (meta.status === "removed") {
      report.bad = true;
      report.notes.push("removed from the Omega Hub");
    }
  } catch (error) {
    if (error instanceof RegistryError && (error.status === 410 || (error.status === 404 && error.code !== NOT_ADMITTED))) {
      report.bad = true;
      report.notes.push(error.status === 410 ? "this version was removed from the Omega Hub" : "this version is no longer on the registry");
      return;
    }
    throw error;
  }
}

export async function outdatedCommand(options: { fix: boolean }, io: OutdatedIo): Promise<number> {
  const { out } = io;
  const lockPath = findLock(io.cwd);
  if (!lockPath) {
    out("No .omega/hub.lock.json here or above it, so there is nothing to check. omega hub add hub:<publisher>/<name> writes one.\n");
    return 0;
  }
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { schema?: string; entries?: Record<string, LockEntry & Record<string, unknown>> };
  const entries = Object.entries(lock.entries ?? {}).filter(([, item]) => str(item.source)?.startsWith("hub:"));
  if (entries.length === 0) {
    out(`${path.relative(io.cwd, lockPath) || lockPath} has no hub: entries, so there is nothing to ask the registry.\n`);
    return 0;
  }
  const byRegistry = new Map<string, [string, LockEntry][]>();
  const reports: Report[] = [];
  let failed = false;
  for (const [id, item] of entries) {
    const ref = parseHubRef(str(item.source) ?? "");
    if (!ref?.version) {
      out(`${id}: ${String(item.source)} is not hub:<publisher>/<name>@<version>; check it by hand.\n`);
      failed = true;
      continue;
    }
    let registry: string;
    try {
      registry = normalizeRegistry(str(item.registry) ?? io.registry);
    } catch (error) {
      out(`${id}: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
      failed = true;
      continue;
    }
    byRegistry.set(registry, [...(byRegistry.get(registry) ?? []), [id, item]]);
  }
  const lockLabel = path.relative(io.cwd, lockPath) || lockPath;
  for (const [registry, items] of byRegistry) {
    // `chosen` binds the flag and environment tokens to io.registry; a lock-named registry gets only its own login.
    const token = resolveToken({ registry, chosen: io.registry, env: io.env, cwd: io.cwd });
    const client = new RegistryClient(registry, io.fetch, undefined, "token" in token ? token.token : undefined);
    const context = { io, lock: lockLabel, ids: items.map(([id]) => id) };
    const refreshed = await refreshBlocklist(client, io.env, out);
    if ("error" in refreshed) {
      const refused = refusedText(refreshed.cause, registry, client, context);
      out(refused ? `${refused}\n` : `${refreshed.error}. Nothing from ${registry} was checked.\n`);
      failed = true;
      continue;
    }
    for (const [id, item] of items) {
      const ref = parseHubRef(str(item.source) as string) as HubRef & { version: string };
      const report: Report = { id, ref, notes: [], bad: false };
      try {
        await checkOne(client, report, refreshed.list, item);
      } catch (error) {
        // The rollout refuses the registry, not this entry: say so once and check nothing more there.
        const refused = refusedText(error, registry, client, context);
        if (refused) {
          out(`${maskCaughtErrorText(error, refused)}\n`);
          failed = true;
          break;
        }
        report.bad = true;
        report.notes.push(maskCaughtErrorText(error, `could not be checked: ${error instanceof RegistryError ? `${error.message}${error.fix ? ` ${error.fix}` : ""}` : error instanceof Error ? error.message : String(error)}`));
      }
      reports.push(report);
    }
  }
  for (const report of reports) out(`${outsideLines([`${report.id}  ${formatRef(report.ref)}  ${report.notes.length === 0 ? "up to date" : report.notes.join("; ")}`])}\n`);
  const moved = reports.filter((report) => report.movedTo !== undefined);
  if (options.fix && moved.length > 0) {
    for (const report of moved) {
      const entry = lock.entries?.[report.id];
      if (!entry) continue;
      const to = formatRef(parseHubRef(`hub:${report.movedTo}`) as HubRef, report.ref.version);
      lock.entries = { ...lock.entries, [report.id]: { ...entry, source: to } };
      out(`--fix: ${report.id} now points at ${to} (it was ${formatRef(report.ref)}). Nothing was upgraded.\n`);
    }
    const temp = `${lockPath}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(lock, null, 2)}\n`);
    renameSync(temp, lockPath);
  } else if (moved.length > 0) out("Run omega hub outdated --fix to point the lock at the moved references (it never upgrades).\n");
  const bad = reports.filter((report) => report.bad).length;
  if (bad > 0) out(`${bad} of ${reports.length} hub: entr${reports.length === 1 ? "y needs" : "ies need"} attention: a yanked or removed version stays on disk until you replace it; omega hub run refuses a removed one.\n`);
  return bad > 0 || failed ? 1 : 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, DATE_SHAPE } from "../../display-cut.js";
import { outsideLines } from "../../consent-text.js";
