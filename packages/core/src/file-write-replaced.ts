/**
 * file-write-replaced.ts — what a `file_write` replaced, said in the part of the result the model keeps.
 *
 * The model's copy of a file_write result drops `evidence.diff`: a diff can be as long as the old file, and the
 * model would pay for it again on every later turn. Over an existing file the diff's `-` lines were the model's
 * only sign that the write destroyed anything, so the result says it at the top level instead.
 *
 * That needs the old file read BEFORE the write, and a failed read told apart from a missing file: a file too large
 * for the sandbox's reader, not text it decodes, or not readable is destroyed just the same. Where the sandbox reads
 * bytes, they are read raw, so `previousBytes` and `unchanged` describe the file on disk, not a decoding that
 * replaced invalid bytes or dropped a byte order mark.
 */
import { createHash } from "node:crypto";
import type { JsonObject, Sandbox } from "./types.js";

/**
 * The file at a path just before a write. `absent`: no file there, as far as the read shows; a read refused by
 * policy, or a failure that shows nothing, is taken for no file too (`why` is that failure), and only `proven` says
 * the read found nothing.
 * `unreadable`: there, but too large for the sandbox's reader, or not readable. `read`: `bytes` as on disk, and
 * `text`, their UTF-8 decoding, the old side of the diff. From a sandbox that reads only text the bytes are that
 * text's (`fromText`), so U+FFFD in it can stand for a byte that was not UTF-8.
 */
export type FileBeforeWrite =
  | { readonly state: "absent"; readonly proven: true }
  | { readonly state: "absent"; readonly proven: false; readonly why: string }
  | { readonly state: "unreadable" }
  | { readonly state: "read"; readonly bytes: Uint8Array; readonly text: string; readonly fromText?: true };

const takenAsAbsent = (failure: unknown): FileBeforeWrite => ({ state: "absent", proven: false, why: messageOf(failure) });
const NOTHING_THERE: FileBeforeWrite = { state: "absent", proven: true };
const UNREADABLE: FileBeforeWrite = { state: "unreadable" };
/** RemoteSandbox's error when the machine behind it has no byte reads. */
const BYTES_UNSUPPORTED = /does not support readFileBytes/u;

/**
 * Never throws: a failed read must not block the write. The old file is read once, for a create as for an
 * overwrite; only a failure that shows nothing about the file costs a second, one-byte read. One read of a hosted
 * sandbox is two requests: an exec that resolves the path, then the download, or for a missing file, a second exec
 * that finds nothing at the path.
 */
export async function readBeforeWrite(sandbox: Sandbox, filePath: string): Promise<FileBeforeWrite> {
  if (typeof sandbox.readFileBytes === "function") {
    let failure: unknown;
    try {
      const bytes = await sandbox.readFileBytes(filePath);
      // Decoded as file_read decodes; for the same bytes, that is what LocalSandbox.readFile returns.
      return { state: "read", bytes, text: Buffer.from(bytes).toString("utf8") };
    } catch (error) {
      failure = error;
    }
    // Only a sandbox that cannot read bytes at all is read as text. Every sandbox in this repository that reads bytes
    // reads text through the same reader, so the text read would fail the same way, and a refusal would come again.
    if (!BYTES_UNSUPPORTED.test(messageOf(failure))) {
      const shown = shownByReadFailure(failure);
      if (shown !== undefined) return shown;
      // Too large for this sandbox's reader: reading one byte still shows the file is there.
      try {
        await sandbox.readFileBytes(filePath, 1);
        return UNREADABLE;
      } catch {
        return takenAsAbsent(failure);
      }
    }
  }
  try {
    const text = await sandbox.readFile(filePath);
    return { state: "read", bytes: Buffer.from(text, "utf8"), text, fromText: true };
  } catch (error) {
    // A failure that shows nothing is taken as a create, so an unexplained error never claims a replaced file.
    return shownByReadFailure(error) ?? takenAsAbsent(error);
  }
}

/** Refusals in words: LocalSandbox's anti-leak policy, a confinement check, the Omega Agents workspace. */
const REFUSED = /\banti-leak policy forbids\b|\bpath escapes\b|\bProtected workspace path refused\b/iu;
/** Nothing there, in words: a quoted ENOENT, "No such file or directory", "No such file in the workspace", a 404. */
const MISSING = /\bENOENT\b|\bno such file\b|\bdoes not exist\b/iu;
/** Not readable, in words: a quoted EACCES or EPERM, or `cat`'s "Permission denied". */
const NOT_READABLE = /\bEACCES\b|\bEPERM\b|\bpermission denied\b/iu;

/**
 * What a failed read shows. An error's code is read before its words, which can quote the path.
 *
 * - Refused by the sandbox's policy: SandboxError's `path_escape`; the harness's `syscall_denied`; LocalSandbox's
 *   "anti-leak policy forbids"; "path escapes", from the confinement checks of LocalSandbox, the hosted sandbox,
 *   the Omega Agents workspace and the provider filesystem; that workspace's "Protected workspace path refused".
 *   Every read of the path meets the same policy, so the read is not tried again: a second refusal would be
 *   reported again, to LocalSandbox's `onViolation` or to the syscall ledger. A refusal shows nothing about the
 *   file, so, like a failure that shows nothing, it is taken for no file; the same policy then judges the write.
 * - Nothing is there: ENOENT; "No such file or directory" (LocalSandbox, `cat`); the hosted sandbox's "No such file
 *   in the workspace", from the existence check it makes before any download, or its HTTP 404's "does not exist",
 *   when the file goes between that check and the download.
 * - Something is there that this process may not read: EACCES or EPERM, or `cat`'s "Permission denied".
 *
 * Any other failure shows nothing.
 */
function shownByReadFailure(error: unknown): FileBeforeWrite | undefined {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code;
  if (code === "ENOENT") return NOTHING_THERE;
  if (code === "path_escape" || code === "syscall_denied") return takenAsAbsent(error);
  if (code === "EACCES" || code === "EPERM") return UNREADABLE;
  const message = messageOf(error);
  if (REFUSED.test(message)) return takenAsAbsent(error);
  if (MISSING.test(message)) return NOTHING_THERE;
  if (NOT_READABLE.test(message)) return UNREADABLE;
  return undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

/**
 * Why text must not be appended to the file, or undefined. An append writes the old text back with the new text after
 * it, so it needs the whole old file, or proof that there is none, and a text that gives the file's bytes back. No
 * refusal names a mode that writes: a model that means to extend the file would replace it.
 */
export function appendRefusal(filePath: string, before: FileBeforeWrite): string | undefined {
  const cannot = `file_write: cannot append to ${filePath} because`;
  if (before.state === "unreadable") return `${cannot} its existing contents could not be read: it is not readable, or it is too large. Nothing was written. Append with a shell command.`;
  if (before.state === "absent") {
    if (before.proven) return undefined;
    const why = before.why.split("\n", 1)[0]!.trim().slice(0, 300).replace(/\.$/u, "");
    return `${cannot} it could not be read first${why === "" ? "" : `: ${why}`}. Nothing was written.`;
  }
  return isUtf8(before) ? undefined : `${cannot} it is not UTF-8 text. The file was not changed. Append with a command or script that writes the file's own encoding.`;
}

/** Latin-1 and UTF-16 bytes, for example, decode to U+FFFD, which does not encode back to them. */
const isUtf8 = (before: Extract<FileBeforeWrite, { state: "read" }>): boolean =>
  before.fromText === true ? !before.text.includes("\u{fffd}") : Buffer.from(before.text, "utf8").equals(before.bytes);

/**
 * What a host needs to undo a write from its diff: `previousSha256`, the hash of the file's old bytes, or null when no
 * file was there, and `previousNotUtf8` when the diff, which is text, cannot give those bytes back. Neither when the
 * read did not show the bytes on disk. For the host only: the model's copy of the result leaves them out.
 */
export function previousContentEvidence(before: FileBeforeWrite): JsonObject {
  if (before.state === "absent") return before.proven ? { previousSha256: null } : {};
  if (before.state === "unreadable" || before.fromText === true) return {};
  return { previousSha256: sha256Hex(before.bytes), ...(isUtf8(before) ? {} : { previousNotUtf8: true }) };
}
export const sha256Hex = (content: string | Uint8Array): string => createHash("sha256").update(content).digest("hex");

/**
 * The result fields for what the write did to what was there: `replaced`, with `previousBytes` when the old file
 * could be read, or `unchanged` when its bytes were the content's. None when nothing was there, or an empty file.
 */
export function replacedFields(before: FileBeforeWrite, content: string): JsonObject {
  if (before.state === "unreadable") return { replaced: true };
  if (before.state === "absent" || before.bytes.byteLength === 0) return {};
  // Every sandbox's writeFile puts the content's UTF-8 encoding on disk.
  return Buffer.from(content, "utf8").equals(before.bytes)
    ? { unchanged: true }
    : { replaced: true, previousBytes: before.bytes.byteLength };
}

/** Files under this many bytes are rewritten freely: losing one costs little, and small files are often rewritten whole. */
const SHRINK_GUARD_MIN_BYTES = 4_096;

/**
 * Why a write that would delete most of a file is refused, or undefined to let it run. A model that means to add a
 * block to a file and sends only the block would replace the whole file with it; `overwrite: true` says the shrink
 * is meant. Only a file whose bytes were read is judged: a file that could not be read gives no size to compare.
 */
export function shrinkRefusal(filePath: string, before: FileBeforeWrite, content: string | Uint8Array): string | undefined {
  if (before.state !== "read" || before.bytes.byteLength < SHRINK_GUARD_MIN_BYTES) return undefined;
  const previous = before.bytes.byteLength;
  const next = Buffer.byteLength(content);
  if (next * 2 >= previous) return undefined;
  return (
    `Not written: ${filePath} has ${previous} bytes and this content has ${next}, so writing it would delete most ` +
    `of the file. file_write replaces the whole file. To change or add part of it, edit it in place (edit_file). ` +
    `To replace the whole file on purpose, call file_write again with overwrite: true.`
  );
}
