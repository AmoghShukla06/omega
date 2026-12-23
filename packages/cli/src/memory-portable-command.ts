/**
 * `omega memory export` and `omega memory import`: a portable memory bundle on the command line.
 *
 * Export seals the store (records, operation log, and memory blocks and links when it has any) into one
 * JSON file that anyone can verify offline. Import verifies the file first and refuses it, writing nothing,
 * when it does not verify; then it appends it to the store, with new ids or (`--preserve-ids`) the source
 * ids, and re-runs the recall probes the exporter recorded.
 *
 * A keyed seal takes its secret from an environment variable NAMED by `--seal-key-env`, never from an
 * argument (arguments end up in shell history and process listings), and the secret is never printed.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  captureMemoryRecallProbes,
  exportPortableMemoryBundleFromStore,
  formatPortableMemoryVerification,
  importPortableMemoryBundle,
  parsePortableMemoryBundle,
  serializePortableMemoryBundle,
  verifyPortableMemoryBundle,
  verifyPortableMemoryRecall,
  type MemoryQuery,
  type MemoryScope,
  type PortableMemoryBundle
} from "@omega/core";
import { requestsHelp } from "./cli-command-help.js";
import type { MemoryCommandIo } from "./memory-command.js";
import { openMemoryFile } from "./project-memory-store.js";

const EXPORT_USAGE = `Usage:
  omega memory export --out <bundle.json> [--store .omega/memory.json] [--exporter-id id] [--note "..."]
      [--probe "query"]... [--scope workspace]... [--org-id id] [--workspace-id id] [--owner-id id]
      [--agent-id id] [--session-id id] [--seal-key-env VAR [--seal-key-id id]] [--json]

Seals the whole store into one file: records, the operation log, and memory blocks and links when the
store has any. --probe records what the store recalls for a query (scoped by --scope and the id flags),
so the importer can check that the moved memory recalls the same. --seal-key-env names an environment
variable holding a secret for a keyed seal; the secret itself is never printed.
`;

const IMPORT_USAGE = `Usage:
  omega memory import --bundle <bundle.json> [--store .omega/memory.json] [--preserve-ids]
      [--seal-key-env VAR] [--dry-run] [--json]

Verifies the bundle and refuses it, writing nothing, when it does not verify (exit 1). Otherwise appends
its records, blocks, links and operation log to the store with new ids, or the source ids with
--preserve-ids (refused, writing nothing, when an id is already in the store). Then re-runs the
bundle's recall probes; a difference exits 1, but the records are already written by then.
--dry-run verifies and reports without writing; with --preserve-ids it also checks the store for
ids already there, and exits 1 when the import would be refused.
`;

const ALL_SCOPES: readonly MemoryScope[] = ["global", "org", "workspace", "agent", "user", "session"];

/**
 * Run `omega memory export` or `omega memory import`. Any other command throws `Unknown memory command`,
 * so `memoryCommand` can hand this every command it does not know itself.
 */
export async function memoryPortableCommand(command: string, args: string[], io: MemoryCommandIo, storePath: string): Promise<number> {
  if (command === "export") return memoryExport(args, io, storePath);
  if (command === "import") return memoryImport(args, io, storePath);
  throw new Error(`Unknown memory command: ${command}`);
}

async function memoryExport(args: string[], io: MemoryCommandIo, storePath: string): Promise<number> {
  if (requestsHelp(args)) {
    io.stdout.write(EXPORT_USAGE);
    return 0;
  }
  const out = valueAfter(args, "--out");
  if (out === undefined) throw new Error("Usage: omega memory export --out <bundle.json>");
  const sealKey = sealKeyFromArgs(args);
  const sealKeyId = valueAfter(args, "--seal-key-id");
  if (sealKeyId !== undefined && sealKey === undefined) {
    throw new Error("--seal-key-id needs --seal-key-env: the id labels a keyed seal, and without a key the export is unkeyed.");
  }
  const store = openMemoryFile(storePath);
  const recallProbes = await captureMemoryRecallProbes(store, valuesAfter(args, "--probe").map((text) => probeQuery(text, args)));
  const bundle = await exportPortableMemoryBundleFromStore(store, {
    exporterId: valueAfter(args, "--exporter-id") ?? `omega-cli:${path.basename(storePath)}`,
    recallProbes,
    ...(valueAfter(args, "--note") !== undefined ? { note: valueAfter(args, "--note")! } : {}),
    ...(sealKey !== undefined ? { sealKey } : {}),
    ...(sealKeyId !== undefined ? { sealKeyId } : {})
  });
  await mkdir(path.dirname(path.resolve(out)), { recursive: true });
  await writeFile(out, `${serializePortableMemoryBundle(bundle)}\n`, "utf8");
  const summary = {
    store: storePath,
    out,
    protocol: bundle.protocol,
    records: bundle.entries.length,
    operations: bundle.operations.length,
    blocks: bundle.blocks?.length ?? 0,
    links: bundle.links?.length ?? 0,
    recallProbes: recallProbes.length,
    bundleHash: bundle.seal.bundleHash,
    keyed: bundle.seal.keyed !== undefined,
    ...(bundle.seal.keyed?.keyId !== undefined ? { sealKeyId: bundle.seal.keyed.keyId } : {})
  };
  output(io, args, summary, [
    `portable bundle exported to ${out} (${bundle.protocol})`,
    `  ${summary.records} records, ${summary.operations} operations, ${summary.blocks} blocks, ${summary.links} links, ${summary.recallProbes} recall probes`,
    `  bundleHash ${summary.bundleHash}${summary.keyed ? " (keyed seal)" : ""}`,
    "  Keep the bundleHash somewhere the bundle's carrier cannot edit, or export with --seal-key-env, to detect a re-sealed edit."
  ]);
  return 0;
}

async function memoryImport(args: string[], io: MemoryCommandIo, storePath: string): Promise<number> {
  if (requestsHelp(args)) {
    io.stdout.write(IMPORT_USAGE);
    return 0;
  }
  const bundlePath = valueAfter(args, "--bundle");
  if (bundlePath === undefined) throw new Error("Usage: omega memory import --bundle <bundle.json>");
  const sealKey = sealKeyFromArgs(args);
  const preserveIds = args.includes("--preserve-ids");
  const parsed = parsePortableMemoryBundle(await readFile(bundlePath, "utf8"));
  const verification = parsed.bundle !== undefined && sealKey !== undefined
    ? verifyPortableMemoryBundle(parsed.bundle, { sealKey })
    : parsed.verification;
  if (parsed.bundle === undefined || !verification.ok) {
    output(io, args, { store: storePath, bundle: bundlePath, refused: true, imported: 0, verification }, [
      formatPortableMemoryVerification(verification),
      `refused ${bundlePath}: nothing was imported into ${storePath}`
    ]);
    return 1;
  }
  const bundle = parsed.bundle;
  if (args.includes("--dry-run")) {
    // New ids cannot collide; kept ids can, and the import would refuse them.
    const collisions = preserveIds ? await idsAlreadyInStore(bundle, storePath) : [];
    const shown = collisions.slice(0, 5).join(", ") + (collisions.length > 5 ? ", ..." : "");
    output(io, args, { store: storePath, bundle: bundlePath, dryRun: true, preserveIds, ...(preserveIds ? { collisions } : {}), verification }, [
      formatPortableMemoryVerification(verification),
      collisions.length > 0
        ? `dry run: ${collisions.length} ids in the bundle are already in ${storePath} (${shown}), so the import would be refused; nothing was written`
        : `dry run: ${bundle.entries.length} records would be imported into ${storePath}; nothing was written`
    ]);
    return collisions.length > 0 ? 1 : 0;
  }
  const store = openMemoryFile(storePath);
  const result = await importPortableMemoryBundle(bundle, store, { preserveIds, ...(sealKey !== undefined ? { sealKey } : {}) });
  const recall = bundle.manifest.recallProbes.length > 0 ? await verifyPortableMemoryRecall(bundle, store) : undefined;
  const carried = result.carried ?? { blocks: 0, links: 0, operations: 0 };
  output(io, args, { store: storePath, bundle: bundlePath, preserveIds, ...result, ...(recall !== undefined ? { recall } : {}) }, [
    `imported ${result.imported} records into ${storePath} (${preserveIds ? "source ids kept" : "new ids"})`,
    `  carried ${carried.blocks} blocks, ${carried.links} links, ${carried.operations} operations`,
    ...(result.unremappedTemporalRefs !== undefined
      ? [`  ${result.unremappedTemporalRefs.length} records keep a supersession pointer to a record outside the bundle`]
      : []),
    ...(recall === undefined
      ? ["  the bundle has no recall probes, so recall was not checked"]
      : [`  recall check: ${recall.ok ? "OK" : "FAILED"} (${recall.probes.filter((probe) => probe.matched).length}/${recall.probes.length} probes match)`]),
    ...(recall !== undefined && !recall.ok
      ? ["  the records were already written: the check runs after the import and does not undo it"]
      : [])
  ]);
  return recall === undefined || recall.ok ? 0 : 1;
}

/** Ids in the bundle (records, blocks, links, log entries) that the store already holds. */
async function idsAlreadyInStore(bundle: PortableMemoryBundle, storePath: string): Promise<string[]> {
  const store = openMemoryFile(storePath);
  const held = new Set(
    [...(await store.list()), ...(await store.listBlocks()), ...(await store.listLinks()), ...(await store.listOperations())].map(
      (item) => item.id
    )
  );
  return [
    ...bundle.entries.map((entry) => entry.record.id),
    ...(bundle.blocks ?? []).map((block) => block.id),
    ...(bundle.links ?? []).map((link) => link.id),
    ...bundle.operations.map((operation) => operation.id)
  ].filter((id) => held.has(id));
}

function sealKeyFromArgs(args: string[]): string | undefined {
  const variable = valueAfter(args, "--seal-key-env");
  if (variable === undefined) return undefined;
  const value = process.env[variable];
  if (value === undefined || value.length === 0) {
    throw new Error(`--seal-key-env ${environmentVariableNameForMessage(variable)}: that environment variable is not set or is empty.`);
  }
  return value;
}

function probeQuery(text: string, args: string[]): MemoryQuery {
  const scopes = valuesAfter(args, "--scope").flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
  for (const scope of scopes) {
    if (!ALL_SCOPES.includes(scope as MemoryScope)) throw new Error(`Unknown --scope ${scope}; use one of ${ALL_SCOPES.join(", ")}.`);
  }
  const ids = { orgId: "--org-id", workspaceId: "--workspace-id", ownerId: "--owner-id", agentId: "--agent-id", sessionId: "--session-id" } as const;
  const bound = Object.fromEntries(
    Object.entries(ids).flatMap(([key, flag]) => (valueAfter(args, flag) !== undefined ? [[key, valueAfter(args, flag)!]] : []))
  );
  return { text, scopes: scopes.length > 0 ? (scopes as MemoryScope[]) : [...ALL_SCOPES], ...bound };
}

/** The value after `flag`, or `undefined` when the flag is absent. A flag given without a value throws. */
function valueAfter(args: readonly string[], flag: string): string | undefined {
  return valuesAfter(args, flag)[0];
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  return args.flatMap((arg, index) => {
    if (arg !== flag) return [];
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
    return [value];
  });
}

function output(io: MemoryCommandIo, args: readonly string[], json: unknown, humanLines: readonly string[]): void {
  io.stdout.write(args.includes("--json") ? `${JSON.stringify(json, null, 2)}\n` : `${humanLines.join("\n")}\n`);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage } from "./environment-variable-name.js";
