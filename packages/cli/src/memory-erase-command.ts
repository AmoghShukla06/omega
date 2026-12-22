/**
 * `omega memory erase`: erase one user's records as one set from the command line.
 *
 * The selection is the administrator's read of a single-org store (how-to/memory/erase-a-users-data.md): every record whose
 * `ownerId` is `--user` (aliases `--owner-id`, `--user-id`), OR whose `workspaceId` is `--workspace-id`, OR whose `sessionId` is
 * one of `--sessions a,b` (or a repeated `--session-id`) and that names no other owner and no other workspace (a session id is
 * not unique across users, so a session selects only the records it does not attribute to someone else); `--org-id`, when
 * given, keeps only the records of that org. `--user`
 * matches `ownerId` only: `omega chat` writes a remembered fact with the chat project as its `workspaceId` and no owner, so a
 * chat project is `--workspace-id <project>`.
 *
 * The selected ids go to ONE `verifiablyDeleteMemories` call, so a byte-identical copy held by another record of the same
 * request verifies after the whole set is erased, while a copy held by a record outside the request keeps its
 * receipt at `verified: false` ('s keyed copy rule). Every receipt is written to `<receipt-dir>/<recordId>.json`.
 *
 * a receipt that reads `verified: false` after that call is re-checked ONCE in the same command, after the whole set
 * is erased (the documented re-run, examples/demos/memory-journey/erase-user.mjs `rerun`): `verifiablyDeleteMemory` runs again on
 * its id. A copy the set held in another form (a turn that holds a remembered fact inside its text) is gone by then, so the
 * re-check verifies, and its receipt (marked `recheck: true`) replaces the first. The re-check counts as verified only when the
 * first pass failed only on held text (the audit-residual reason), the verify passes, AND no live record holds the erased text in
 * its content or a tag (the same text anywhere, or a text that holds it in the same workspace or owner) and no parked record sits
 * in that workspace or owner; a record that holds it is named by id on screen, and the first receipt is kept. a record counts only when the erasure could own it or it derives from the erased record (fi-security ruling 2026-11-30).
 *
 * Line 1 names the matched records by kind, from the fields `omega chat` writes (no record text): chat turns, remembered facts,
 * summaries, learned conventions and other (memoryEraseRecordKind); a selection of only unknown kinds keeps the plain line.
 *
 * The original file an ingest saved in `.omega/media-vault` is erased with the last memory that uses it (memory-erase-media.ts). A
 * file that stays is named, and the receipts of its records read `verified: false`.
 *
 * The screen is value-free: ids, the keyed digest prefix, counts and verdicts; no record's text.
 *
 * No existence oracle (refusal spec r3): an empty selection gives one neutral answer, MEMORY_ERASE_NO_RECORDS with the same cause
 * whether the named user or workspace has records elsewhere (another org) or none at all.
 *
 * Exit codes: 0 at least one record matched and every receipt verified; 1 no record matched (MEMORY_ERASE_NO_RECORDS) or a
 * thrown failure; 2 a usage refusal (no selector, an unknown flag); 3 erased with at least one receipt verified=false after the
 * re-check (a result, not a refusal).
 */
import { omegaDocsUrl } from "./docs-urls.js";
import { constants, existsSync } from "node:fs";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  memoryDeletionReceiptToJson,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
  type JsonObject, type MemoryDeletionReceipt,
  type MemoryRecord
} from "@omega/core";
import { eraseMediaFiles, type ErasedMediaFile } from "./memory-erase-media.js"; import type { ChatFilesPlace, ForgottenFiles } from "./chat/forget-original-files.js"; import type { MemoryStore } from "@omega/core";
import { MEMORY_ERASE_USAGE } from "./memory-erase-usage.js";
import { maskEchoedValue } from "./environment-variable-name.js";
import { parseStrictFlags, refuseStrictFlags, type StrictFlagTable } from "./strict-flags.js";

interface MemoryEraseIo {
  readonly stdout: { write(chunk: string): unknown };
}

/** The flags `omega memory erase` reads; any other is refused (exit 2). No --tenancy, --all-tenants or --no-cascade. */
export const MEMORY_ERASE_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory erase",
  valueFlags: Object.freeze([
    "--user", "--owner-id", "--user-id", "--workspace-id", "--sessions", "--session-id", "--org-id",
    "--store", "--receipt-dir", "--reason", "--requested-by", "--session-store"
  ]),
  booleanFlags: Object.freeze(["--dry-run", "--verbose", "--json", "--help", "-h", "--blocks", "--verify-receipts", "--transcripts"])
});

const DEFAULT_STORE = ".omega/memory.json";
const CHAT_STORE = ".omega/chat-memory.json";
const DEFAULT_RECEIPT_DIR = ".omega/erase-receipts";
const DEFAULT_REASON = "erasure request";
/** Receipt lines shown before the count of the rest, unless --verbose. */
const SHOWN = 3;
/** Unverified receipt lines shown beyond the first SHOWN, unless --verbose. */
const SHOWN_UNVERIFIED = 5;
const ERASE_EXIT_UNVERIFIED = 3;
/** The value flags that name one value each; `--sessions` and `--session-id` are lists. Aliases of one field share a row. */
const SINGLE_VALUE_FIELDS: ReadonlyArray<readonly string[]> = Object.freeze([
  ["--user", "--owner-id", "--user-id"], ["--workspace-id"], ["--org-id"], ["--store"], ["--receipt-dir"], ["--reason"], ["--requested-by"], ["--session-store"]
]);

/** The selection an erase reads, as given. */
export interface MemoryEraseSelection {
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly sessionIds?: readonly string[];
  readonly orgId?: string;
}

/**
 * A refusal in the RL envelope shape (refusal spec r3): a kind, a MEMORY_ code, a one-sentence cause, the next step, the docs
 * page and whether a retry as typed can pass. A local stand-in for Core's `refusal()` constructor, which is not at this base;
 * swap this helper for that constructor when it lands. Every part of `cause` the caller typed is scrubbed (secret shapes and
 * known key values masked, terminal control sequences removed); `next` interpolates nothing.
 */
export interface MemoryEraseRefusal {
  readonly kind: "input";
  readonly code: "MEMORY_ERASE_NO_SELECTOR" | "MEMORY_ERASE_FLAG_REFUSED" | "MEMORY_ERASE_NO_RECORDS" | "MEMORY_ERASE_RECEIPT_DIR" | "MEMORY_ERASE_STORE";
  readonly cause: string;
  readonly next: string;
  readonly docs: string;
  readonly retryable: false;
}

const MEMORY_ERASE_DOCS = "https://docs.futureagi.com/docs/omega/memory/cli";

function memoryEraseRefusal(code: MemoryEraseRefusal["code"], cause: string, next: string): MemoryEraseRefusal {
  return { kind: "input", code, cause, next, docs: MEMORY_ERASE_DOCS, retryable: false };
}

/**
 * A value the caller typed, as a line may show it: secret shapes and known key values masked, control and escape sequences
 * removed, and the home directory shown as `~`.
 */
function shown(value: string): string {
  return maskEchoedValue(homeAsTilde(value.replace(TERMINAL_CONTROL, "")));
}
function homeAsTilde(value: string): string {
  const home = homedir();
  return home.length > 1 ? value.split(home).join("~") : value;
}
// ESC/CSI/OSC sequences, then any other C0 or C1 control character.
const TERMINAL_CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]|[\u0000-\u001f\u007f-\u009f]/gu;

/**
 * Prints `refusal` (stderr: the cause, then `Next: <next>`; `--json`: `{ refusal }` on stdout, with no `error` and no failed
 * status: a refusal is an outcome, not an error) and returns `exit`: 2 for a usage refusal, 1 for an empty selection.
 */
function refuse(io: MemoryEraseIo, json: boolean, refusal: MemoryEraseRefusal, exit: 1 | 2): number {
  if (json) io.stdout.write(`${JSON.stringify({ refusal }, null, 2)}\n`);
  else process.stderr.write(`${refusal.cause}\nNext: ${refusal.next}\n`);
  return exit;
}

export async function memoryEraseCommand(rawArgs: readonly string[], io: MemoryEraseIo): Promise<number> {
  const json = rawArgs.includes("--json"); // read before the parse, so a refused command line under --json still answers in JSON
  const parsed = parseStrictFlags(rawArgs, MEMORY_ERASE_FLAG_TABLE);
  // An unknown flag, a missing value or a value on a switch: the shared strict-flag refusal (exit 2), as every
  // `omega memory` command prints it; nothing is read or erased.
  if (!parsed.ok) return refuseStrictFlags(io.stdout, json, parsed);
  // One pass over the parsed tokens: each value flag with its value, each switch, and anything else (a positional word, or `--`).
  const values: Array<readonly [string, string]> = [], switches = new Set<string>();
  let stray = false;
  for (let index = 0; index < parsed.args.length; index += 1) {
    const token = parsed.args[index]!;
    if (MEMORY_ERASE_FLAG_TABLE.valueFlags.includes(token)) values.push([token, parsed.args[(index += 1)]!]);
    else if (MEMORY_ERASE_FLAG_TABLE.booleanFlags.includes(token)) switches.add(token);
    else stray = true;
  }
  if (switches.has("--help") || switches.has("-h")) {
    io.stdout.write(`${MEMORY_ERASE_USAGE}\n`);
    return 0;
  }
  if (stray) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_FLAG_REFUSED", "omega memory erase takes no positional argument. Nothing was erased.", "Name the records with --user, --workspace-id or --sessions."), 2);
  }
  // A field given twice with two different values is refused, not read as the last one: an erase cannot be undone.
  for (const field of SINGLE_VALUE_FIELDS) {
    const given = [...new Set(values.filter(([flag]) => field.includes(flag)).map(([, value]) => value))];
    if (given.length > 1) {
      return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_FLAG_REFUSED", `${field.join(" / ")} is given ${given.length} different values. Nothing was erased.`, "Give each selector and option once."), 2);
    }
  }
  const last = (...flags: string[]): string | undefined => values.filter(([flag]) => flags.includes(flag)).at(-1)?.[1]; if (switches.has("--verify-receipts")) return memoryEraseVerifyReceipts(io, json, values, switches, last); // re-check a receipt folder
  const sessionIds = [...new Set(values.flatMap(([flag, value]) =>
    flag === "--sessions" ? value.split(",").map((part) => part.trim()).filter(Boolean) : flag === "--session-id" ? [value] : []))];
  const ownerId = last("--user", "--owner-id", "--user-id");
  const workspaceId = last("--workspace-id");
  const orgId = last("--org-id");
  const selection: MemoryEraseSelection = {
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(sessionIds.length > 0 ? { sessionIds } : {}),
    ...(orgId !== undefined ? { orgId } : {})
  };
  if (ownerId === undefined && workspaceId === undefined && sessionIds.length === 0) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_NO_SELECTOR", "omega memory erase needs a selector: --user, --workspace-id or --sessions. Nothing was erased.", "Name the records, for example omega memory erase --user <id> --sessions a,b, or --workspace-id <project> for an omega chat project."), 2);
  } if (switches.has("--transcripts") && orgId !== undefined) return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_FLAG_REFUSED", "--org-id does not narrow a saved chat session, which carries no org, so --transcripts cannot keep to that org. Nothing was erased.", "Run the erase with --transcripts and without --org-id, or with --org-id and without --transcripts."), 2);
  const receiptDir = last("--receipt-dir") ?? DEFAULT_RECEIPT_DIR;
  const dryRun = switches.has("--dry-run");
  const verbose = switches.has("--verbose");
  const words = selectionWords(selection);
  const sessions = new Set(sessionIds);
  const withBlocks = switches.has("--blocks");
  const targets: EraseTarget[] = [];
  for (const { storePath, store } of await openEraseStores(last("--store"))) {
    const matching = (await store.list()).filter((record) => memoryEraseSelects(record, selection, sessions));
    const matchingBlocks = withBlocks ? (await store.listBlocks()).filter((block) => memoryEraseSelectsBlock(block, selection)) : [];
    targets.push({ storePath, store, records: matching, blocks: matchingBlocks });
  }
  const matched = targets.filter((target) => target.records.length > 0 || target.blocks.length > 0);
  const storeNames = (matched.length > 0 ? matched : targets).map((target) => shown(path.basename(target.storePath))).join(matched.length > 0 ? " and " : " or ");
  const storeBody = { store: (matched[0] ?? targets[0]!).storePath, ...(targets.length > 1 ? { stores: targets.map((target) => target.storePath) } : {}) };
  const records = targets.flatMap((target) => target.records); const blocks = targets.flatMap((target) => target.blocks); const transcripts = await selectTranscripts(switches, last("--session-store"), selection); // --blocks, --transcripts
  if (records.length === 0 && blocks.length === 0 && (transcripts?.records.length ?? 0) === 0) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_NO_RECORDS", `0 records erased: no record in ${storeNames}${transcripts !== undefined ? ` and no chat session in ${shown(path.basename(transcripts.storePath))}` : ""} matches (${words}).`, "Check the selector and --store; an omega chat project is --workspace-id <project>."), 1);
  }
  const ids = records.map((record) => record.id);
  const header = transcripts === undefined
    ? `erase: ${ids.length} record${ids.length === 1 ? "" : "s"}${withBlocks ? ` and ${blocks.length} block${blocks.length === 1 ? "" : "s"}` : ""} match (${words}) in ${storeNames}${memoryEraseKindWords(records)}`
    : `erase: ${ids.length} record${ids.length === 1 ? "" : "s"}${withBlocks ? `, ${blocks.length} block${blocks.length === 1 ? "" : "s"}` : ""} and ${transcriptWords(transcripts.records.length)} match (${words}) in ${storeNames} and ${shown(path.basename(transcripts.storePath))}${memoryEraseKindWords(records)}`;
  if (dryRun) {
    const shown = verbose ? ids : ids.slice(0, SHOWN);
    const media = await eraseSelectedMedia(targets, last("--store"), true);
    output(io, json, { ...storeBody, selection, dryRun: true, matched: ids.length, erased: 0, verified: 0, receiptDir, receipts: [], ...mediaBody(media), ...(withBlocks ? { blocksMatched: blocks.length, blocksErased: 0, blocksVerified: 0, blockReceipts: [] } : {}), ...(transcripts !== undefined ? transcriptsBody(transcripts, []) : {}) }, [
      header,
      ...shown.map((id) => `  ${id}`), ...moreLine(ids.length - shown.length), ...(verbose ? blocks : blocks.slice(0, SHOWN)).map((block) => `  ${block.id}`), ...moreLine(verbose ? 0 : blocks.length - SHOWN),
      ...(transcripts?.matches ?? []).map((match) => `  ${transcripts!.module.chatSessionMatchLine(match, shownValue)}`), ...mediaLines(media, verbose),
      "nothing erased (--dry-run)"
    ]);
    return 0;
  }
  const reason = last("--reason") ?? DEFAULT_REASON;
  const requestedBy = last("--requested-by") ?? requestedByDefault(selection);
  // The receipt folder is made and checked BEFORE anything is erased, so a folder that cannot take the receipts erases nothing.
  const receiptFile = receiptFileNames(receiptDir);
  const unsafe = ids.find((id) => path.basename(id) !== id || id === "." || id === ".." || path.dirname(path.resolve(path.join(receiptDir, `${id}.json`))) !== path.resolve(receiptDir));
  if (unsafe !== undefined) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", "A selected record id is not a plain file name, so its receipt cannot be written inside the receipt folder. Nothing was erased.", "Erase that record with omega memory delete <id> --erase."), 1);
  }
  try {
    await mkdir(receiptDir, { recursive: true });
    await access(receiptDir, constants.W_OK);
  } catch {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", `The receipt folder ${shown(receiptDir)} cannot be created or written. Nothing was erased.`, "Pass --receipt-dir with a folder this user can write."), 1);
  }
  const firstPasses = new Map<EraseTarget, Awaited<ReturnType<typeof verifiablyDeleteMemories>>>(); const blockReceipts: MemoryBlockErasureReceipt[] = [];
  for (const target of targets) {
    firstPasses.set(target, target.records.length > 0 ? await verifiablyDeleteMemories(target.store, target.records.map((record) => record.id), { reason, requestedBy }) : []);
  }
  for (const target of targets) blockReceipts.push(...await eraseSelectedBlocks(target.store, target.blocks, receiptFile, { reason, requestedBy }));
  const sessionReceipts = transcripts !== undefined ? await transcripts.module.eraseChatSessions(transcripts.storePath, transcripts.records, receiptDir, { reason, requestedBy }) : [];
  // each receipt that read verified=false is re-checked once, after the whole set is erased. A copy that another of the
  // stores still holds makes a receipt read verified=false too, so "verified" means gone from every store of this erase.
  const left = new Map(targets.length > 1 ? await Promise.all(targets.map(async (target) => [target, await target.store.list(undefined, { allTenants: true })] as const)) : []);
  const results = [];
  for (const target of targets) {
    const elsewhere = targets.flatMap((other) => (other === target ? [] : left.get(other) ?? []));
    const recheck = await recheckUnverified(target.store, target.records, firstPasses.get(target)!, { reason, requestedBy }, elsewhere);
    results.push({ recheck, receipts: firstPasses.get(target)!.map((first) => ({ first, recheck, receipt: recheck.verified.get(first.recordId) ?? heldElsewhereReceipt(first, recheck) })) });
  }
  // The original files of the erased records: a file that stays keeps the receipts of its records at verified=false.
  const media = await eraseSelectedMedia(targets, last("--store"), false);
  const kept = new Set(media.filter((file) => !file.erased).flatMap((file) => file.recordIds));
  const entries = results.flatMap((result) => result.receipts).map((entry) => (kept.has(entry.receipt.recordId) ? { ...entry, receipt: { ...entry.receipt, verified: false } } : entry));
  const firstPass = entries.map((entry) => entry.first);
  const receipts = entries.map((entry) => entry.receipt);
  const receiptJson = entries.map(({ receipt, recheck }) => ({
    ...memoryDeletionReceiptToJson(receipt), ...(recheck.verified.has(receipt.recordId) ? { recheck: true } : {}), ...mediaBody(media.filter((file) => file.recordIds.includes(receipt.recordId)))
  }));
  for (const [index, receipt] of receiptJson.entries()) {
    const file = receiptFile(entries[index]!.receipt.recordId);
    await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
    await chmod(file, 0o644);
  }
  const erased = firstPass.filter((receipt) => receipt.deleted).length;
  const verified = receipts.filter((receipt) => receipt.verified).length;
  const shownDir = `${shown(receiptDir).replace(/\/+$/u, "")}/`;
  let unverifiedShown = 0;
  const lines = entries.flatMap(({ first, receipt, recheck }, index) => {
    const show = verbose || index < SHOWN || (!receipt.verified && unverifiedShown++ < SHOWN_UNVERIFIED);
    if (!show) return [];
    return [recheck.verified.has(receipt.recordId) ? `  ${recheckedLine(first, receipt.verified)}` : `  ${summarizeMemoryDeletionReceipt(receipt)}`];
  });
  const held = receipts.length - lines.length;
  const checked = results.reduce((sum, { recheck }) => sum + recheck.checked, 0), recheckVerified = results.reduce((sum, { recheck }) => sum + recheck.verified.size, 0);
  const recheckBody = checked > 0
    ? { recheck: { checked, verified: recheckVerified, heldBy: Object.fromEntries(results.flatMap(({ recheck }) => [...recheck.heldBy])) as JsonObject } }
    : {};
  output(io, json, { ...storeBody, selection, dryRun: false, matched: ids.length, erased, verified, receiptDir, receipts: receiptJson, ...mediaBody(media), ...recheckBody, ...(withBlocks ? { blocksMatched: blocks.length, blocksErased: blockReceipts.filter((receipt) => receipt.found).length, blocksVerified: blockReceipts.filter((receipt) => receipt.verified).length, blockReceipts } : {}), ...(transcripts !== undefined ? transcriptsBody(transcripts, sessionReceipts) : {}) }, [
    header,
    ...lines, ...blockReceipts.map((receipt, index) => `  ${summarizeMemoryBlockErasure(receipt, blocks[index])}`),
    ...sessionReceipts.map((receipt) => `  ${transcripts!.module.summarizeChatSessionErasure(receipt, shownValue)}`),
    ...(held > 0 ? [`  … ${held} more receipts in ${shownDir}`] : []),
    ...(checked > 0 ? [`re-checked ${checked} receipt(s) after the set: ${recheckVerified} verified`] : []),
    ...entries.filter(({ first, recheck }) => recheck.unverified.includes(first.recordId)).map(({ first, recheck }) => `  ${heldByLine(first.recordId, recheck.heldBy.get(first.recordId) ?? [], recheck.derived.includes(first.recordId), first)}`),
    ...mediaLines(media, verbose),
    `${erased} erased, ${verified} verified · ${withBlocks ? blockCountWords(blockReceipts) : ""}${transcripts !== undefined ? transcripts.module.chatSessionCountWords(sessionReceipts) : ""}${receipts.length + blockReceipts.length + sessionReceipts.length} receipts in ${shownDir}`,
    ...results.flatMap((result) => unverifiedHints(result.receipts.map((entry) => entry.receipt), result.recheck)), // one line per cause, from each receipt's own cause; nothing about another owner's records
    ...(kept.size > 0 ? [`${kept.size} receipt(s) read ${KEPT_FILE_HINT}`] : []),
    notErasedHereLine(withBlocks, transcripts !== undefined, kept.size > 0)
  ]);
  return verified === receipts.length && blockReceipts.every((receipt) => receipt.verified) && sessionReceipts.every((receipt) => receipt.verified) ? 0 : ERASE_EXIT_UNVERIFIED;
}

/** What the re-check after the set found: the ids it re-checked, the receipts that verified, and the live records holding a copy. */
interface MemoryEraseRecheck {
  readonly checked: number;
  /** recordId -> the re-check receipt, for each re-check that verified with no live record holding the erased text. */
  readonly verified: ReadonlyMap<string, Awaited<ReturnType<typeof verifiablyDeleteMemory>>>;
  /** The re-checked ids that still read verified=false, in receipt order. */
  readonly unverified: readonly string[];
  /** recordId -> the ids of the live records that hold its erased text (ids only, no text). Every unverified id has an entry. */
  readonly heldBy: ReadonlyMap<string, readonly string[]>;
  /** the re-checked ids whose erased text only a record derived from them, of another owner, holds; that record is not named here. */
  readonly derived: readonly string[];
}

/** Holder ids shown on one line before the count of the rest. */
const SHOWN_HOLDERS = 3;

/**
 * re-check each receipt of `firstPass` that read verified=false ONCE, after the whole set is erased: the verify of
 * `verifiablyDeleteMemory` runs again on its id. It counts as verified only when that verify passes and no live record holds the
 * erased text: the same text in any record, or a text that holds it in a record of the same workspace or owner. The erased texts
 * are the ones `records` read before the erase; they are compared in memory only and not printed. `elsewhere` holds the live
 * records of the other stores of this erase: a receipt whose text one of them holds is checked too, and reads verified=false.
 */
async function recheckUnverified(
  store: FileMemoryStore,
  records: readonly MemoryRecord[],
  firstPass: ReadonlyArray<Awaited<ReturnType<typeof verifiablyDeleteMemory>>>,
  options: { readonly reason: string; readonly requestedBy: string },
  elsewhere: readonly MemoryRecord[] = []
): Promise<MemoryEraseRecheck> {
  const copied = new Set(records.filter((target) => elsewhere.some((record) => (couldOwn(record, target) || derivedFrom(record, new Set([target.id]))) && holdsErasedText(record, target))).map((record) => record.id));
  const pending = [...new Set(firstPass.filter((receipt) => !receipt.verified || copied.has(receipt.recordId)).map((receipt) => receipt.recordId))];
  const verified = new Map<string, Awaited<ReturnType<typeof verifiablyDeleteMemory>>>();
  const heldBy = new Map<string, readonly string[]>();
  if (pending.length === 0) return { checked: 0, verified, unverified: [], heldBy, derived: [] };
  const again = new Map<string, Awaited<ReturnType<typeof verifiablyDeleteMemory>>>();
  for (const recordId of pending) again.set(recordId, await verifiablyDeleteMemory(store, recordId, options));
  const live = await store.list(undefined, { allTenants: true });
  // A parked (evicted) record is listed without its text, so one in the erased record's workspace or owner counts as a holder.
  const parked = await store.listTombstones({ allTenants: true });
  const erased = new Map(records.map((record) => [record.id, record]));
  const firstOf = new Map(firstPass.map((receipt) => [receipt.recordId, receipt]));
  const derived: string[] = [];
  for (const recordId of pending) {
    const target = erased.get(recordId);
    // (fi-security ruling 2026-11-30): a holder counts only when the erasure could own it or it derives from the subject; a record
    // of another owner with no provenance link is that owner's own data, and nothing about it reaches this erase's output.
    const subject = new Set(target === undefined ? [] : [recordId, ...records.filter((record) => sameOwner(record, target)).map((record) => record.id)]);
    const holding = target === undefined ? [] : [
      ...[...live.filter((record) => record.id !== recordId), ...elsewhere].filter((record) => (couldOwn(record, target) || derivedFrom(record, subject)) && holdsErasedText(record, target)),
      ...parked.filter((tombstone) => tombstone.id !== recordId && couldOwn(tombstone, target) && samePlace(tombstone, target))
    ];
    const holders = holding.filter((holder) => couldOwn(holder, target!)).map((holder) => holder.id); // a derived record of another owner holds the receipt and is not named
    if (holding.length > holders.length && (firstOf.get(recordId)!.verified || heldTextSignature(firstOf.get(recordId)!))) derived.push(recordId); // only a receipt that failed on held text alone is put down to a derived record
    if (target !== undefined && heldTextSignature(firstOf.get(recordId)!) && again.get(recordId)!.verified && holding.length === 0) verified.set(recordId, again.get(recordId)!);
    else heldBy.set(recordId, holders);
  }
  return { checked: pending.length, verified, unverified: pending.filter((recordId) => !verified.has(recordId)), heldBy, derived };
}

function contentText(content: MemoryRecord["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

/**
 * The reason `verifiablyDeleteMemory` gives when an operation-log entry in the erased place still holds the erased text (Memory's
 * MEMORY_ERASED_AUDIT_RESIDUAL_REASON). A re-check is accepted only for a first pass that failed with this reason alone; when the
 * wording differs, no re-check is accepted, so a change there fails closed.
 */
const HELD_TEXT_REASON = "Erasure is incomplete: an operation-log entry in the erased record's tenant and scope still names the erased id or holds its text.";
/** Memory's MEMORY_ERASED_KEYED_COPY_REASON and MEMORY_ERASED_DERIVED_COPY_REASON, the reasons of a copy held by another record. */
const KEYED_COPY_REASON = "Erasure is incomplete: another record of the erased record's owner, workspace or session still holds the erased text.";
const DERIVED_COPY_REASON = "Erasure is incomplete: a record derived from the erased record still holds the erased text.";

/**
 * Whether `first` failed only because another entry held the erased text: found and deleted, no dangling link, no file residue,
 * and the held-text reason. A tag copy, a derived fact or any other cause keeps its receipt at verified=false.
 */
function heldTextSignature(first: Awaited<ReturnType<typeof verifiablyDeleteMemory>>): boolean {
  return !first.verified && first.found && first.deleted && first.auditContentResidual && !first.physicalResidual
    && first.physicalResidualReason === undefined && first.danglingLinkIds.length === 0
    && [HELD_TEXT_REASON, KEYED_COPY_REASON, DERIVED_COPY_REASON].includes(first.auditVerificationReason ?? "");
}

/** Whether `other` shares the workspace or the owner of `target`. */
function samePlace(other: { readonly workspaceId?: string; readonly ownerId?: string }, target: MemoryRecord): boolean {
  return (target.workspaceId !== undefined && other.workspaceId === target.workspaceId) || (target.ownerId !== undefined && other.ownerId === target.ownerId);
}

/**
 * Whether live `record` holds the erased text of `target`, in its content or a tag: the same text, or a text holding it in the same
 * workspace or owner. The caller reads only the records the erasure could own or that derive from the subject.
 */
function holdsErasedText(record: MemoryRecord, target: MemoryRecord): boolean {
  const text = contentText(target.content);
  if (text === "") return false;
  const held = [contentText(record.content), ...(Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === "string") : [])];
  if (held.some((value) => value === text)) return true;
  return samePlace(record, target) && held.some((value) => value.includes(text));
}

/** The receipt line of a re-check that verified: the first pass's id and keyed digest prefix, then the verdict (failed when an original file is kept). */
function recheckedLine(first: Awaited<ReturnType<typeof verifiablyDeleteMemory>>, verified = true): string {
  return [
    `memory ${first.recordId} ${first.deleted ? "erased" : "NOT erased"}`,
    ...(first.contentSha256 !== undefined ? [`sha256=${first.contentSha256.slice(0, 12)}…`] : []),
    "re-checked after the set",
    verified ? "verified ✓" : "VERIFY FAILED ✗"
  ].join(" · ");
}

/**
 * The line of a re-check that still reads verified=false, from the receipt's own cause: the records in reach holding a copy, by id;
 * else a record derived from the erased record (not named); else the operation-log reason in user words; else that no live record
 * holds a copy.
 */
function heldByLine(recordId: string, holders: readonly string[], derived = false, first?: Awaited<ReturnType<typeof verifiablyDeleteMemory>>): string {
  if (holders.length === 0 && (derived || first?.auditVerificationReason === DERIVED_COPY_REASON)) return `memory ${recordId}: ${ERASE_LINE_DERIVED}`;
  if (holders.length === 0 && first?.auditVerificationReason === HELD_TEXT_REASON) return `memory ${recordId}: ${ERASE_LINE_OPERATION_LOG}`;
  if (holders.length === 0) return `memory ${recordId}: verified=false after the re-check, with no live record holding a copy; its receipt names the cause`;
  const named = holders.slice(0, SHOWN_HOLDERS).join(", ");
  const more = holders.length > SHOWN_HOLDERS ? ` and ${holders.length - SHOWN_HOLDERS} more` : "";
  return `memory ${recordId}: a copy is still held by record ${named}${more}`;
}

/** The kinds line 1 names, in this order. */
const KIND_WORDS: ReadonlyArray<readonly [MemoryEraseRecordKind, string, string]> = Object.freeze([
  ["chat-turn", "chat turn", "chat turns"],
  ["remembered-fact", "remembered fact", "remembered facts"],
  ["summary", "summary", "summaries"],
  ["learned-convention", "learned convention", "learned conventions"],
  ["other", "other", "other"]
]);

/** What a matched record is, read from the fields `omega chat` writes, not from its text. */
export type MemoryEraseRecordKind = "chat-turn" | "remembered-fact" | "summary" | "learned-convention" | "other";

/**
 * The kind of `record`: a remembered fact (`remember`'s origin, or the user-fact tag of the chat's /remember), a chat turn (the
 * runtime's automatic turn writes carry `metadata.turnRole`, or with echo demotion off the run id and the conversation tag; a turn
 * checkpoint carries `metadata.checkpointSource`), a summary
 * (the project-init summary, a compaction summary, a record of kind summary), a learned convention, else other.
 */
export function memoryEraseRecordKind(record: MemoryRecord): MemoryEraseRecordKind {
  const metadata: Record<string, unknown> = record.metadata !== null && typeof record.metadata === "object" ? record.metadata as Record<string, unknown> : {};
  const tags: readonly unknown[] = Array.isArray(record.tags) ? record.tags : [];
  const kind: unknown = (record as { readonly kind?: unknown }).kind;
  if (metadata["origin"] === "assistant-remember-tool" || tags.includes("user-fact")) return "remembered-fact";
  if (metadata["turnRole"] === "user" || metadata["turnRole"] === "assistant" || metadata["checkpointSource"] === "omega-chat/turn-checkpoint") return "chat-turn";
  // An automatic turn write with echo demotion off carries no turnRole: the run id, the conversation tag, and session scope or the automatic-write mark.
  if (typeof metadata["runId"] === "string" && tags.includes("conversation") && (record.scope === "session" || metadata["omegaAutomaticWrite"] === true)) return "chat-turn";
  if (metadata["kind"] === "project-init" || metadata["kind"] === "summary" || kind === "summary" || metadata["omegaCompactedTurns"] !== undefined || tags.includes("summary")) return "summary";
  if (metadata["learned"] === true && kind === "procedural") return "learned-convention";
  return "other";
}

/** Line 1's kind words, `: 18 chat turns, 7 remembered facts, 2 summaries`, or "" when every record is of an unknown kind. */
function memoryEraseKindWords(records: readonly MemoryRecord[]): string {
  const counts = new Map<MemoryEraseRecordKind, number>();
  for (const record of records) { const kind = memoryEraseRecordKind(record); counts.set(kind, (counts.get(kind) ?? 0) + 1); }
  if ((counts.get("other") ?? 0) === records.length) return "";
  return `: ${KIND_WORDS.filter(([kind]) => counts.has(kind)).map(([kind, one, many]) => `${counts.get(kind)} ${counts.get(kind) === 1 ? one : many}`).join(", ")}`;
}

/**
 * Whether `record` is selected: its owner, workspace or session is named (OR), and its org is `--org-id` when given (AND). A
 * record selected by its session alone must name no other owner and no other workspace: session ids are not unique across
 * users, so `--user dana --sessions s2` does not reach another owner's record in a session also called s2.
 */
export function memoryEraseSelects(record: MemoryRecord, selection: MemoryEraseSelection, sessions: ReadonlySet<string> = new Set(selection.sessionIds ?? [])): boolean {
  if (selection.orgId !== undefined && record.orgId !== selection.orgId) return false;
  if (selection.ownerId !== undefined && record.ownerId === selection.ownerId) return true;
  if (selection.workspaceId !== undefined && record.workspaceId === selection.workspaceId) return true;
  return record.sessionId !== undefined && sessions.has(record.sessionId)
    && (record.ownerId === undefined || record.ownerId === selection.ownerId)
    && (record.workspaceId === undefined || record.workspaceId === selection.workspaceId);
}

/** The selection as words for line 1 and the refusal: `owner dana or workspace dana or session s1,s2; org acme`, each value scrubbed. */
function selectionWords(selection: MemoryEraseSelection): string {
  return shown(selectionText(selection));
}

function selectionText(selection: MemoryEraseSelection): string {
  const named = [
    ...(selection.ownerId !== undefined ? [`owner ${selection.ownerId}`] : []),
    ...(selection.workspaceId !== undefined ? [`workspace ${selection.workspaceId}`] : []),
    ...(selection.sessionIds !== undefined ? [`session ${selection.sessionIds.join(",")}`] : [])
  ].join(" or ");
  return selection.orgId !== undefined ? `${named}; org ${selection.orgId}` : named;
}

/** `requestedBy` when `--requested-by` is not given: the selector named (the owner, else the workspace, else the sessions). */
function requestedByDefault(selection: MemoryEraseSelection): string {
  if (selection.ownerId !== undefined) return selection.ownerId;
  if (selection.workspaceId !== undefined) return `workspace:${selection.workspaceId}`;
  return `sessions:${(selection.sessionIds ?? []).join(",")}`;
}

function output(io: MemoryEraseIo, json: boolean, body: unknown, lines: readonly string[]): void {
  io.stdout.write(json ? `${JSON.stringify(body, null, 2)}\n` : `${lines.join("\n")}\n`);
}
// (S8): `--blocks`, appended so no line above moves. Each selected block (its owner is --user, or its workspace is
// --workspace-id) is erased with verifiablyEraseMemoryBlock after the records, and its receipt is written to <receipt-dir>/<blockId>.json.
import { eraseMemoryBlockWithReceipt, memoryBlockShortIdOf, memoryEraseSelectsBlock, summarizeMemoryBlockErasure, writeMemoryBlockReceipt } from "./memory-block-erasure.js";
import type { MemoryBlock, MemoryBlockErasureReceipt } from "@omega/memory";

async function eraseSelectedBlocks(store: FileMemoryStore, blocks: readonly MemoryBlock[], receiptFile: (id: string) => string, options: { readonly reason: string; readonly requestedBy: string }): Promise<MemoryBlockErasureReceipt[]> {
  const receipts: MemoryBlockErasureReceipt[] = [];
  for (const block of blocks) {
    const receipt = await eraseMemoryBlockWithReceipt(store, block, options);
    if (path.basename(block.id) === block.id) await writeMemoryBlockReceipt(receiptFile(block.id), receipt);
    receipts.push(receipt);
  }
  return receipts;
}

/** `1 block erased, 1 verified · ` for the count line of an erase with --blocks. */
function blockCountWords(receipts: readonly MemoryBlockErasureReceipt[]): string {
  const erased = receipts.filter((receipt) => receipt.found).length;
  return `${erased} block${erased === 1 ? "" : "s"} erased, ${receipts.filter((receipt) => receipt.verified).length} verified · `;
}

// (S8): the dry run counts the ids it does not print, and `--verify-receipts` re-checks a receipt folder against the store
// as it reads at the call (for example after a restart). Appended so no line above moves.
import { readdir, readFile } from "node:fs/promises";
import { recheckMemoryDeletionReceipt, type MemoryDeletionReceiptRecheck } from "@omega/memory";

/** The dry run's count of the ids it did not print, `  … 24 more (all with --verbose)`, or nothing. */
function moreLine(hidden: number): string[] {
  return hidden > 0 ? [`  … ${hidden} more (all with --verbose)`] : [];
}

/** The flags `--verify-receipts` reads with it; a selector or an erase option is refused, so a re-check erases nothing. */
const VERIFY_RECEIPTS_VALUE_FLAGS: readonly string[] = Object.freeze(["--store", "--receipt-dir"]);
const VERIFY_RECEIPTS_SWITCHES: readonly string[] = Object.freeze(["--verify-receipts", "--json"]);

/** One receipt file's re-check: the file name, and the result, or `undefined` when the file is not a readable erase receipt. */
interface VerifiedReceiptFile {
  readonly file: string;
  readonly result?: MemoryDeletionReceiptRecheck;
}

/**
 * `omega memory erase --verify-receipts [--receipt-dir <dir>] [--store <path>]`: every `*.json` receipt in the folder is re-checked
 * against the store as it reads at the call, with the memory package's recheckMemoryDeletionReceipt (the id is absent, and no live
 * record or operation-log entry holds the receipt's keyed digest). One line per receipt that fails, then `N receipts re-checked: M
 * verified`; exit 0 when every receipt verifies, 3 otherwise. Value-free: ids and counts. Nothing is erased or written.
 */
async function memoryEraseVerifyReceipts(io: MemoryEraseIo, json: boolean, values: ReadonlyArray<readonly [string, string]>, switches: ReadonlySet<string>, last: (...flags: string[]) => string | undefined): Promise<number> {
  const extra = [...values.map(([flag]) => flag).filter((flag) => !VERIFY_RECEIPTS_VALUE_FLAGS.includes(flag)), ...[...switches].filter((flag) => !VERIFY_RECEIPTS_SWITCHES.includes(flag))];
  if (extra.length > 0) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_FLAG_REFUSED", `--verify-receipts re-checks a receipt folder and takes no ${[...new Set(extra)].join(", ")}. Nothing was erased.`, "Run omega memory erase --verify-receipts with --receipt-dir and --store only."), 2);
  }
  const receiptDir = last("--receipt-dir") ?? DEFAULT_RECEIPT_DIR;
  let names: string[];
  try {
    names = (await readdir(receiptDir)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", `The receipt folder ${shown(receiptDir)} does not exist or cannot be read. Nothing was re-checked.`, "Pass --receipt-dir with the folder omega memory erase wrote its receipts to."), 1);
  }
  if (names.length === 0) {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_RECEIPT_DIR", `The receipt folder ${shown(receiptDir)} holds no receipt. Nothing was re-checked.`, "Pass --receipt-dir with the folder omega memory erase wrote its receipts to."), 1);
  }
  const stores = await openEraseStores(last("--store"));
  const storeNames = stores.map(({ storePath }) => shown(path.basename(storePath))).join(" and ");
  try {
    for (const { storePath } of stores) await access(storePath, constants.R_OK);
  } catch {
    return refuse(io, json, memoryEraseRefusal("MEMORY_ERASE_STORE", `The store ${storeNames} does not exist or cannot be read, so no receipt can be re-checked against it.`, "Pass --store with the store the receipts were written from."), 1);
  }
  const checked: VerifiedReceiptFile[] = [];
  for (const file of names) {
    const receipt = await readReceiptFile(path.join(receiptDir, file));
    if (receipt === undefined) checked.push({ file });
    else checked.push({ file, result: mergeRechecks(await Promise.all(stores.map(({ store }) => recheckMemoryDeletionReceipt(store, receipt)))) });
  }
  const verified = checked.filter((entry) => entry.result?.verified === true).length;
  const shownDir = `${shown(receiptDir).replace(/\/+$/u, "")}/`;
  output(io, json, {
    store: stores[0]!.storePath, ...(stores.length > 1 ? { stores: stores.map(({ storePath }) => storePath) } : {}), receiptDir, verifyReceipts: true, checked: checked.length, verified,
    receipts: checked.map(({ file, result }) => (result === undefined ? { file, readable: false, verified: false } : { file, ...result, heldBy: [...result.heldBy] }))
  }, [
    ...checked.filter((entry) => entry.result?.verified !== true).map((entry) => `  ${failedReceiptLine(entry)}`),
    `${checked.length} receipt${checked.length === 1 ? "" : "s"} re-checked: ${verified} verified (${shownDir} against ${storeNames})`,
    ...(verified < checked.length ? ["Next: erase each copy named above, write a new receipt with omega memory delete <id> --erase --receipt-out <receipt-dir>/<id>.json, then run omega memory erase --verify-receipts again"] : [])
  ]);
  return verified === checked.length ? 0 : ERASE_EXIT_UNVERIFIED;
}

/** The receipt fields the re-check reads, from a JSON file `omega memory erase` wrote, or `undefined` when it is not one. */
async function readReceiptFile(file: string): Promise<{ readonly recordId?: string; readonly blockId?: string; readonly found?: boolean; readonly contentSha256?: string; readonly verified?: boolean } | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const body = parsed as Record<string, unknown>;
  const own = (key: string): unknown => (Object.hasOwn(body, key) ? body[key] : undefined);
  if (own("protocol") !== "omega-memory-deletion/v0") return undefined;
  const recordId = own("recordId"), blockId = own("blockId"), found = own("found"), contentSha256 = own("contentSha256"), verified = own("verified") === true;
  if (typeof recordId === "string" && recordId !== "") {
    return { recordId, verified, ...(typeof found === "boolean" ? { found } : {}), ...(typeof contentSha256 === "string" ? { contentSha256 } : {}) };
  }
  return typeof blockId === "string" && blockId !== "" ? { blockId, verified } : undefined;
}

/** The line of one receipt that did not verify: the id, then each cause found, by id and count only. */
function failedReceiptLine({ file, result }: VerifiedReceiptFile): string {
  if (result === undefined) return `receipt ${shown(file)}: not a readable erase receipt`;
  const causes = [
    ...(result.idPresent ? [`the ${result.kind} is in the store again`] : []),
    ...(result.heldBy.length > 0 ? [`a copy is held by record ${result.heldBy.slice(0, SHOWN_HOLDERS).map(shown).join(", ")}${result.heldBy.length > SHOWN_HOLDERS ? ` and ${result.heldBy.length - SHOWN_HOLDERS} more` : ""}`] : []),
    ...(result.operationsHolding > 0 ? [`${result.operationsHolding} operation-log entr${result.operationsHolding === 1 ? "y holds" : "ies hold"} its text`] : []),
    ...(!result.digestCompared ? ["the receipt has no keyed digest this store can compare, so copies cannot be looked for"] : []),
    ...(result.physicalResidual ? ["the store reports file residue"] : []),
    ...(result.receiptUnverified ? ["its erase receipt reads verified=false"] : [])
  ];
  const id = result.kind === "block" ? `block ${shown(memoryBlockShortIdOf(result.id))}` : `memory ${shown(result.id)}`;
  return `${id}: ${causes.length > 0 ? causes.join("; ") : "a check could not run"} · VERIFY FAILED ✗`;
}

// (S8): `--transcripts`, appended so no cited line above moves. The saved chat sessions the selection names (see
// chat-session-erasure.ts) are erased after the records and the blocks, one receipt `<recordId>.json` per session in the same
// receipt folder; a session receipt that reads verified=false makes the exit status 3. The session module is loaded only
// when --transcripts is given.
type ChatSessionErasureModule = typeof import("./chat-session-erasure.js");

interface SelectedTranscripts {
  readonly module: ChatSessionErasureModule;
  readonly storePath: string;
  readonly records: Awaited<ReturnType<ChatSessionErasureModule["listChatSessionRecords"]>>;
  readonly matches: ReturnType<ChatSessionErasureModule["chatSessionMatch"]>[];
}

/** The saved chat sessions `--transcripts` selects, or undefined without the flag. */
async function selectTranscripts(switches: ReadonlySet<string>, sessionStore: string | undefined, selection: MemoryEraseSelection): Promise<SelectedTranscripts | undefined> {
  if (!switches.has("--transcripts")) return undefined;
  const module = await import("./chat-session-erasure.js");
  const storePath = sessionStore ?? module.DEFAULT_CHAT_SESSION_STORE;
  const records = (await module.listChatSessionRecords(storePath)).filter((record) => module.chatSessionEraseSelects(record, selection));
  return { module, storePath, records, matches: records.map((record) => module.chatSessionMatch(record)) };
}

/** `1 chat session`, `2 chat sessions`. */
function transcriptWords(count: number): string {
  return `${count} chat session${count === 1 ? "" : "s"}`;
}

/** A session id as a line shows it: the scrub every typed value gets. */
function shownValue(value: string): string {
  return shown(value);
}

/** The `--json` fields of `--transcripts`. */
function transcriptsBody(transcripts: SelectedTranscripts, receipts: ReadonlyArray<Awaited<ReturnType<ChatSessionErasureModule["eraseChatSessions"]>>[number]>): JsonObject {
  return {
    sessionStore: transcripts.storePath,
    sessionsMatched: transcripts.records.length,
    sessions: transcripts.matches.map((match) => ({ ...match })),
    sessionsErased: receipts.filter((receipt) => receipt.erased).length,
    sessionsVerified: receipts.filter((receipt) => receipt.verified).length,
    sessionReceipts: receipts.map((receipt) => ({ ...receipt, heldBy: [...receipt.heldBy] }))
  };
}

export const MEMORY_ERASE_USER_DATA_DOCS = omegaDocsUrl("how-to/memory/erase-a-users-data");

/** The trailing line: what this erase leaves, by what it was asked to erase. */
function notErasedHereLine(blocks: boolean, transcripts: boolean, files: boolean): string {
  const kept = files ? "the original files named above" : "";
  if (blocks && transcripts) return `not erased here: ${kept || "nothing"}`;
  const left = blocks ? "chat transcripts" : transcripts ? "memory blocks" : "memory blocks and chat transcripts";
  return `not erased here: ${kept && `${kept}, `}${left} (docs: ${MEMORY_ERASE_USER_DATA_DOCS})`;
}

// ---- the verified=false lines come from each receipt's own cause ----

/** The re-check line of a receipt whose erased text a record derived from it holds. */
export const ERASE_LINE_DERIVED = "verified=false after the re-check: a record derived from the erased record still holds its text";
/** The re-check line of a receipt that failed on the operation-log reason with no record holding a copy. */
export const ERASE_LINE_OPERATION_LOG = "verified=false after the re-check: an operation-log entry in this record's place still names it or holds its text";

/** A record's id field as the store reads it: a non-empty string, else "" (no owner, no workspace). */
function idOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Whether `other` is not of a known other organization and has the owner of `target` (two records with no owner share the absent owner). */
function sameOwner(other: { readonly ownerId?: string; readonly orgId?: string }, target: MemoryRecord): boolean {
  return !(idOf(other.orgId) !== "" && idOf(target.orgId) !== "" && other.orgId !== target.orgId) && idOf(other.ownerId) === idOf(target.ownerId);
}

/**
 * Whether the erasure of `target` could own `other` (Memory's rule, fi-security ruling 2026-11-30 item 1): not of a known other
 * organization, and of the same owner, or with no owner in the workspace or the session of `target`.
 */
function couldOwn(other: { readonly ownerId?: string; readonly orgId?: string; readonly workspaceId?: string; readonly sessionId?: string }, target: MemoryRecord): boolean {
  if (idOf(other.orgId) !== "" && idOf(target.orgId) !== "" && other.orgId !== target.orgId) return false;
  if (idOf(other.ownerId) === idOf(target.ownerId)) return true;
  return idOf(other.ownerId) === "" && ((idOf(target.workspaceId) !== "" && other.workspaceId === target.workspaceId) || (idOf(target.sessionId) !== "" && other.sessionId === target.sessionId));
}

/** Whether `record`'s metadata links it to a record of `subject` (a summary or consolidated record, a conversation fact, a migration, a promotion). */
function derivedFrom(record: MemoryRecord, subject: ReadonlySet<string>): boolean {
  const metadata: unknown = record.metadata, fact: unknown = metadata !== null && typeof metadata === "object" ? (metadata as Record<string, unknown>)["fact"] : undefined;
  const read = (container: unknown, key: string): unknown => container !== null && typeof container === "object" && Object.hasOwn(container, key) ? (container as Record<string, unknown>)[key] : undefined;
  const ids = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];
  const spans = read(fact, "sourceSpans");
  return [
    ...ids(read(metadata, "consolidatedFrom")), ...ids(read(metadata, "sourceRecordIds")), read(metadata, "migratedRecordId"),
    ...ids(read(fact, "sourceRecordIds")), ...(Array.isArray(spans) ? spans.map((span) => read(span, "recordId")) : []), read(read(fact, "eventTime"), "sourceRecordId")
  ].some((id) => typeof id === "string" && subject.has(id));
}

/**
 * The closing lines for the receipts that read verified=false, one per cause, each with its count: a copy held by a record in reach
 * ("erase it too"); a copy held by a record derived from the erased record; the operation-log reason; any other cause. No line when
 * every receipt verified.
 */
function unverifiedHints(receipts: ReadonlyArray<Awaited<ReturnType<typeof verifiablyDeleteMemory>>>, recheck: MemoryEraseRecheck): string[] {
  const counts = { reach: 0, derived: 0, log: 0, rest: 0 };
  for (const receipt of receipts) {
    if (receipt.verified) continue;
    if ((recheck.heldBy.get(receipt.recordId)?.length ?? 0) > 0) counts.reach += 1;
    else if (recheck.derived.includes(receipt.recordId) || receipt.auditVerificationReason === DERIVED_COPY_REASON) counts.derived += 1;
    else if (receipt.auditVerificationReason === HELD_TEXT_REASON) counts.log += 1;
    else counts.rest += 1;
  }
  return [
    ...(counts.reach > 0 ? [`${counts.reach} receipt(s) read verified=false: another record outside this request holds the same text; erase it too, then re-check with omega memory delete <id> --erase`] : []),
    ...(counts.derived > 0 ? [`${counts.derived} receipt(s) read verified=false: a record derived from the erased record still holds its text; re-check with omega memory delete <id> --erase`] : []),
    ...(counts.log > 0 ? [`${counts.log} receipt(s) read verified=false: an operation-log entry in the erased record's place still names it or holds its text; re-check with omega memory delete <id> --erase`] : []),
    ...(counts.rest > 0 ? [`${counts.rest} receipt(s) read verified=false: each receipt names its cause; re-check with omega memory delete <id> --erase`] : [])
  ];
}

// ---- the stores one erase covers ----

/** One store of an erase, with the records and blocks the selection names in it. */
interface EraseTarget {
  readonly storePath: string;
  readonly store: FileMemoryStore;
  readonly records: readonly MemoryRecord[];
  readonly blocks: readonly MemoryBlock[];
}

/**
 * The stores an erase reads: `--store` alone when it is given, else every store memory goes to by default in this directory. Those
 * are `omega memory put` and `list`'s, `omega memory ingest`'s, the chat's (the same file unless OMEGA_CHAT_STATE_DIR is set), and the files the chat's configuration routes
 * memory to. Only files that exist are opened; when there is none, the names stay for the refusal.
 */
async function openEraseStores(explicit: string | undefined): Promise<ReadonlyArray<{ readonly storePath: string; readonly store: FileMemoryStore }>> {
  if (explicit !== undefined) return [{ storePath: explicit, store: new FileMemoryStore(explicit) }];
  const [all, migration] = await Promise.all([defaultStorePaths(process.cwd(), process.env, []), import("./user-data-migration.js")]);
  const present = all.filter((file) => existsSync(file));
  for (const file of present) {
    if (migration.needsPlaintextMemoryMigration(file, process.env)) await migration.ensureMemoryStoreMigrated(file, { env: process.env, notice: (line) => { process.stderr.write(`${line}\n`); } });
  }
  return (present.length > 0 ? present : all).map((storePath) => ({ storePath, store: new FileMemoryStore(storePath) }));
}

/** Where each receipt goes: `<id>.json`, or `<id>.2.json` when another store of the same erase holds that id too. */
function receiptFileNames(receiptDir: string): (id: string) => string {
  const used = new Map<string, number>();
  return (id) => {
    const count = (used.get(id) ?? 0) + 1;
    used.set(id, count);
    return path.join(receiptDir, count === 1 ? `${id}.json` : `${id}.${count}.json`);
  };
}

/** `first`, read as verified=false when another store of the erase still holds the erased text (its own store no longer does). */
function heldElsewhereReceipt(first: Awaited<ReturnType<typeof verifiablyDeleteMemory>>, recheck: MemoryEraseRecheck): Awaited<ReturnType<typeof verifiablyDeleteMemory>> {
  if (!first.verified || !recheck.unverified.includes(first.recordId)) return first;
  return { ...first, verified: false, auditContentResidual: true, auditVerificationReason: recheck.derived.includes(first.recordId) ? DERIVED_COPY_REASON : KEYED_COPY_REASON };
}

/** One receipt against several stores: it verifies when it verifies against each of them. */
function mergeRechecks(results: readonly MemoryDeletionReceiptRecheck[]): MemoryDeletionReceiptRecheck {
  return {
    ...results[0]!,
    idPresent: results.some((result) => result.idPresent),
    heldBy: [...new Set(results.flatMap((result) => result.heldBy))],
    operationsHolding: results.reduce((sum, result) => sum + result.operationsHolding, 0),
    digestCompared: results.every((result) => result.digestCompared),
    physicalResidual: results.some((result) => result.physicalResidual),
    verified: results.every((result) => result.verified)
  };
}

// ---- the original files an ingest saved ----

/**
 * Erases (or, in a dry run, lists) the original files of the selected records. Whether another memory uses one is read from the
 * default stores too when `--store` names one store, because they share the vault.
 */
function eraseSelectedMedia(targets: readonly EraseTarget[], explicit: string | undefined, dryRun: boolean): Promise<readonly ErasedMediaFile[]> {
  const records = targets.flatMap((target) => target.records);
  return eraseMediaFiles({
    root: process.cwd(),
    records,
    storePaths: targets.map((target) => target.storePath),
    stores: async () => [...targets, ...(explicit !== undefined ? await openEraseStores(undefined) : [])].map(({ store }) => store),
    mayName: (record) => records.some((target) => couldOwn(record, target)),
    dryRun
  });
}

/** Why a receipt with a kept original file is not verified, and what to do. */
const KEPT_FILE_HINT = "verified=false: an original file named above is kept; erase the memory that uses it, or delete the file yourself when nothing needs it";

/**
 * The original files of the one record `omega memory delete <id> --erase` handled, by the rules of {@link eraseSelectedMedia}: the
 * receipt with `mediaFiles`, which reads `verified: false` while a file is kept, and the lines for the screen. `before` is the record
 * as the store held it, or undefined when the id was already gone: a file that lists the id is then looked for all the same, so a
 * second run does not call a kept file erased. A delete that removed nothing touches no file, and one a tenant view refused
 * (`allowed` false) names none.
 */
export async function eraseOriginalFilesOfRecord(erased: MemoryDeletionReceipt, before: MemoryRecord | undefined, store: FileMemoryStore, storePath: string, allowed: boolean): Promise<{
  readonly receipt: MemoryDeletionReceipt;
  readonly receiptJson: JsonObject;
  readonly lines: readonly string[];
  readonly kept: boolean;
}> {
  const record = before ?? ({ id: erased.recordId } as MemoryRecord);
  const media = allowed && (erased.deleted || before === undefined) ? await eraseSelectedMedia([{ storePath, store, records: [record], blocks: [] }], storePath, false) : [];
  const kept = media.some((file) => !file.erased);
  const receipt = kept ? { ...erased, verified: false } : erased;
  const summary = kept && !erased.found ? `memory ${erased.recordId} not found (already absent) · VERIFY FAILED ✗` : summarizeMemoryDeletionReceipt(receipt);
  return { receipt, receiptJson: { ...memoryDeletionReceiptToJson(receipt), ...mediaBody(media) }, lines: [summary, ...mediaLines(media, true), ...(kept ? [KEPT_FILE_HINT] : [])], kept };
}

/**
 * The `mediaFiles` field of the `--json` answer and of a receipt, or nothing when no original file belongs to the records: per
 * folder and outcome, how many files. It never holds a file name: that is the hash of the content, so a stored receipt could
 * confirm later what the file was.
 */
function mediaBody(files: readonly ErasedMediaFile[]): { readonly mediaFiles?: JsonObject[] } {
  const groups = new Map<string, readonly ErasedMediaFile[]>();
  for (const media of files) {
    const key = JSON.stringify([path.dirname(media.file), media.erased, media.reason]);
    groups.set(key, [...(groups.get(key) ?? []), media]);
  }
  const mediaFiles = [...groups.values()].map((group) => ({
    folder: path.dirname(group[0]!.file),
    files: group.length,
    recordIds: [...new Set(group.flatMap(({ recordIds }) => recordIds))],
    erased: group[0]!.erased,
    ...(group[0]!.reason !== undefined ? { reason: group[0]!.reason } : {})
  }));
  return mediaFiles.length > 0 ? { mediaFiles } : {};
}

/** The original files on the screen, each `erased`, `NOT erased: <why>` or, in a dry run, `would be erased`: every kept one, and the first three others. */
function mediaLines(files: readonly ErasedMediaFile[], verbose: boolean): string[] {
  const rows = files.filter((media, index) => verbose || index < SHOWN || media.reason !== undefined);
  return [
    ...rows.map(({ file, erased, reason }) => `  original file ${erased ? `in ${shown(path.dirname(file))}/` : shown(file)} ${erased ? "erased" : reason !== undefined ? `NOT erased: ${reason}` : "would be erased"}`),
    ...(files.length > rows.length ? [`  … ${files.length - rows.length} more original files (all with --verbose)`] : [])
  ];
}

/** Every file memory goes to by default in `cwd`, whether it exists or not: relative to `cwd` when it is in it. `args` can name another chat store. */
async function defaultStorePaths(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<string[]> {
  const [{ resolveMemoryStorePath }, { loadChatConfig }] = await Promise.all([import("./chat/memory-store-path.js"), import("./chat/config.js")]);
  const routes = loadChatConfig(cwd, env).memory?.backends ?? [];
  const files = [DEFAULT_STORE, CHAT_STORE, resolveMemoryStorePath([], cwd, env), resolveMemoryStorePath(args, cwd, env), ...routes.map((route) => route.path)];
  return [...new Set(files.map((file) => path.resolve(cwd, file)))].map((file) => {
    const relative = path.relative(cwd, file);
    return relative.startsWith("..") ? file : relative;
  });
}

// ---- the original files of what a chat forgets ----

/** What a chat says under a kept original file. */
const FORGET_KEPT_FILE_HINT = "  The original file named above is kept. Erase the memory that uses it, or delete the file yourself when nothing needs it.";
/** What a chat says when `/forget undo` cannot bring everything back. */
const FORGET_ERASED_FILE_HINT = "  /forget undo restores the memory, not an erased original file.";

/**
 * The original files of the memories a chat forgot, by the rules of {@link eraseSelectedMedia}: every default store is read, and the
 * chat's own `memory`, which a host may supply. A chat is no place to upgrade a store file, so one that still needs it is read as it is.
 */
export async function eraseOriginalFilesOfForgotten(forgotten: readonly MemoryRecord[], memory: MemoryStore, place: ChatFilesPlace, dryRun: boolean): Promise<ForgottenFiles> {
  const { workspaceRoot: root, env, args } = place;
  const [storePaths, { needsPlaintextMemoryMigration }] = await Promise.all([defaultStorePaths(root, env, args), import("./user-data-migration.js")]);
  const media = await eraseMediaFiles({
    root,
    records: forgotten,
    storePaths,
    stores: async () => [memory, ...storePaths.map((file) => path.resolve(root, file)).filter((file) => existsSync(file))
      .map((file) => new FileMemoryStore(file, needsPlaintextMemoryMigration(file, env) ? { encryption: false } : {}))],
    mayName: (record) => forgotten.some((target) => couldOwn(record, target)),
    deleted: true,
    dryRun
  });
  const receipts = new Map<string, JsonObject[]>();
  for (const { id } of forgotten) {
    const { mediaFiles } = mediaBody(media.filter((file) => file.recordIds.includes(id)));
    if (mediaFiles !== undefined) receipts.set(id, mediaFiles);
  }
  const kept = new Set(media.filter((file) => file.reason !== undefined).flatMap((file) => file.recordIds));
  return {
    receipts,
    kept,
    lines: [...mediaLines(media, true), ...(kept.size > 0 ? [FORGET_KEPT_FILE_HINT] : []), ...(media.some((file) => file.reason === undefined) ? [FORGET_ERASED_FILE_HINT] : [])]
  };
}
