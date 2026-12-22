// what a decision entry of the run record holds of the reviewer's content, pure. A respond decision's entry
// carries the instruction the agent read (`detail.response`), and an approve with edits the arguments it ran with
// (`detail.edits`), when Studio records content. With capture off the entry withholds them and marks the fields
// (`responseWithheld` / `editsWithheld`). The run record distinguishes recorded content from a withheld value.

import type { StudioListedReceipt, StudioReceipt } from "@omega/studio-protocol/client";
import { own } from "../util/shared-guards.js";
import { EDITED_VALUE_WITHHELD, INSTRUCTION_WITHHELD } from "./withheld-labels.js";

/** Recorded with its value, or withheld; a withheld edit keeps the names of the arguments it edited (`names`). */
export type HeldContent<T> = { readonly recorded: true; readonly value: T } | { readonly recorded: false; readonly names?: readonly string[] };

export interface DecisionContent {
  /** A respond decision's instruction; absent for any other decision. */
  readonly instruction?: HeldContent<string>;
  /** An approve with edits: the arguments or input it ran with; absent when nothing was edited. */
  readonly edits?: HeldContent<unknown>;
}

/** Older sealed receipts lack the flag; a mask and an identical local instruction are indistinguishable in those rows. */
const LEGACY_WITHHELD: ReadonlySet<string> = new Set(["[redacted]", "reviewer note withheld"]);

/** What a decision entry holds of the reviewer's instruction and edited arguments; empty for any other entry. */
export function decisionContentOf(receipt: Pick<StudioReceipt, "action" | "detail">): DecisionContent {
  const detail = receipt.detail as unknown;
  if (receipt.action !== "interrupt.resolve" || detail === null || typeof detail !== "object" || Array.isArray(detail)) return {};
  const fields = detail as Readonly<Record<string, unknown>>;
  const response = own(fields, "response");
  const responded = own(fields, "decision") === "respond" || response !== undefined || own(fields, "responseWithheld") === true;
  const withheld = Object.hasOwn(fields, "responseWithheld") ? fields.responseWithheld !== false
    : typeof response === "string" && LEGACY_WITHHELD.has(response);
  const instruction: HeldContent<string> | undefined = !responded ? undefined
    : typeof response === "string" && !withheld ? { recorded: true, value: response } : { recorded: false };
  const editsField = own(fields, "edits");
  const edited = editsField !== undefined || own(fields, "editsWithheld") === true;
  const editsObject = editsField !== null && typeof editsField === "object" && !Array.isArray(editsField);
  const edits: HeldContent<unknown> | undefined = !edited ? undefined
    : editsObject && own(fields, "editsWithheld") !== true ? { recorded: true, value: editsField }
    : editsObject && Object.keys(editsField).length > 0 ? { recorded: false, names: Object.keys(editsField) } : { recorded: false };
  return { ...(instruction === undefined ? {} : { instruction }), ...(edits === undefined ? {} : { edits }) };
}

/** "a, b and c", "a and b", "a". */
const both = (parts: readonly string[]): string => parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;

/** Where else local capture keeps the text (content-off-surfaces-842r6.test.ts counts each view). */
const VIEWS = "the Timing view, your project's own trace file and the Graph's step outputs.";
/** What local capture shows beyond the run record, for an instruction and for edited values. */
const INSTRUCTION_SURFACES = `The trace summary omits instruction text, but detailed traces and model replies can contain it: ${VIEWS}`;
const EDITS_SURFACES = `Detailed traces, tool results and model replies can contain the edited values: ${VIEWS}`;
/**
 * The setting that keeps it out of new entries, as `omega dev --help` names it; `omega serve` takes no content lane option
 * (its server records on the local lane). A change of mode does not erase existing entries.
 */
export const LIMIT_CAPTURE = "To keep instruction text and edited values out of new receipts, restart omega dev with --content-lane=off. " +
  "omega serve has no capture-off option. Changing modes does not erase existing receipts, and run outputs can still contain those values.";
/**
 * What removes a recorded one: the Runs sheet's Delete run (routes/runs.ts deleteRun) or deleting the conversation, and
 * what neither removes. The trace file goes with Studio's startup sweep, which reads the SQLite run index (http/server.ts),
 * so a Postgres run store keeps it.
 */
export const RECORDED_ALREADY = "For an instruction or edited values already recorded: Delete run in Runs (or deleting its conversation, " +
  "for an agent's turns) removes the turn's stored steps, checkpoints and events; on the local SQLite run store, Studio also removes " +
  "its trace file on its next start. The entries in this record stay, because the chain covers them as written, and a trace file " +
  "your project writes itself is yours to remove.";
/**
 * With capture off, what the entries keep and leave out, folded under "Why some values are hidden" in the run record
 * (AuditDrawer.tsx), with the labels each view shows (withheld-labels.ts). Entries sealed under local capture keep their
 * values in the stored record. The reviewer-note placeholder also applies to recognized instruction text in output
 * views, recorded events, and traces, not to delivery; an edited value reads its own label in every decision view.
 */
export const CAPTURE_OFF = "With content capture off, each entry shows the decision, who made it and when, and the names of any " +
  `edited arguments. An entry reads \u201c${INSTRUCTION_WITHHELD}\u201d in place of the instruction text and ` +
  `\u201c${EDITED_VALUE_WITHHELD}\u201d in place of each edited value. In chat, the instruction reads ` +
  "\u201cINSTRUCTION SENT \u2014 TEXT WITHHELD IN THIS VIEW (content capture off)\u201d and an edited value reads " +
  `\u201c${EDITED_VALUE_WITHHELD}\u201d, next to the value the call asked for. An entry written with capture off does not store ` +
  "them; one sealed while local capture was on still holds them in the stored record. The model or workflow still receives " +
  "the instruction. \u201creviewer note withheld\u201d is the placeholder for reviewer instruction text: Studio shows it for " +
  "recognized copies in displayed run and step outputs, recorded events, and traces, and the API returns it in place of " +
  "withheld instructions. Tool results, model replies and run outputs can still contain edited values, " +
  "because the run used them. The run's own saved state keeps what the run used, so Continue and later decisions work.";

/**
 * The lines under the chain's verdict about the reviewer content its entries hold. With any entry that records an
 * instruction or edited arguments: that local capture stores them and the chain check covers them, which other views
 * can carry the text, how to stop capture and what to do about a recorded one; it names only what the entries hold
 * (instructions, edited arguments, or both). None when no entry records either: entries shown with capture off get the
 * run record's lead line and CAPTURE_OFF, folded, instead (AuditDrawer.tsx). `captureOn`: the server does not say content-lane-off (routes/capabilities.ts);
 * otherwise the entries' own record says only that it was on when written.
 */
export function contentLines(receipts: readonly Pick<StudioReceipt, "action" | "detail">[], captureOn = false): readonly string[] {
  const held = receipts.map(decisionContentOf);
  const instructions = held.some((item) => item.instruction?.recorded === true);
  const edits = held.some((item) => item.edits?.recorded === true);
  const stored = both([...(instructions ? ["reviewer instructions"] : []), ...(edits ? ["edited arguments"] : [])]);
  return !instructions && !edits ? [] : [
    `${captureOn ? "Local content capture is on." : "Local content capture was on when these entries were written."} This record stores ` +
      `${stored}, and the chain check verifies them as stored. ${instructions ? INSTRUCTION_SURFACES : EDITS_SURFACES}`,
    LIMIT_CAPTURE, RECORDED_ALREADY
  ];
}

/** Whether any of these entries withholds an instruction or edited arguments (written with content capture off). */
export function hasWithheld(receipts: readonly Pick<StudioReceipt, "action" | "detail">[]): boolean {
  return receipts.map(decisionContentOf).some((item) => item.instruction?.recorded === false || item.edits?.recorded === false);
}

/** The entries of the chain not shown here, by what they belong to (from each entry's run and conversation). */
export interface OtherEntries { readonly turns: number; readonly conversations: number; readonly studio: number }

/** Sorts the chain's entries that are not among `shown` (by stored row): another turn's, a conversation's own, the rest of Studio's. */
export function otherEntriesOf(
  all: readonly Pick<StudioListedReceipt, "rowId" | "runId" | "threadId">[], shown: readonly Pick<StudioListedReceipt, "rowId">[]
): OtherEntries {
  const here = new Set(shown.map((receipt) => receipt.rowId));
  const others = all.filter((receipt) => !here.has(receipt.rowId));
  const turns = others.filter((receipt) => receipt.runId !== null).length;
  const conversations = others.filter((receipt) => receipt.runId === null && receipt.threadId !== null).length;
  return { turns, conversations, studio: others.length - turns - conversations };
}

/**
 * "Chain verified · N entries", and when this drawer shows fewer than the chain holds, how many it shows and what the
 * others are: counted when `others` adds up to them, named by kind otherwise.
 */
export function chainCountWords(length: number, shown: number, others?: OtherEntries): string {
  const total = `Chain verified · ${length} ${length === 1 ? "entry" : "entries"}`;
  if (shown >= length) return total;
  const rest = length - shown;
  const counted = others !== undefined && others.turns + others.conversations + others.studio === rest;
  const parts = !counted ? ["other turns", "conversation changes", "other Studio writes"] : [
    ...(others.turns > 0 ? [`other turns (${others.turns})`] : []),
    ...(others.conversations > 0 ? [`conversation changes (${others.conversations})`] : []),
    ...(others.studio > 0 ? [`other Studio writes (${others.studio})`] : [])
  ];
  return `${total} · ${shown} shown here. The other ${rest} ${rest === 1 ? "is" : "are"} from ${both(parts)}.`;
}
