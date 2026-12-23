/**
 * The notice for an image attachment that did not load (f0014).
 *
 * `buildMultimodalInput` already knows WHY a ref failed ("could not read image file \"shot.png\": ENOENT…",
 * the size cap, an unsupported extension, a FIFO), but the TUI printed the one generic
 * "Image input couldn't complete. [TUI-FILE-001] Check the connection and configuration, then retry."
 * per failure — a missing local file read as a network fault, and never said WHICH file. One line per
 * failed ref now names the file and the reason, and says what happened to the turn: the message stays
 * in the composer for editing or retry. Paths and causes go through the shared TUI redaction + cap.
 */
import { safeTuiDetailText } from "./error-safety.js";

/** One failed ref as `buildMultimodalInput` reports it. `<image-input>` marks a whole-turn cap. */
export interface ImageAttachmentFailure {
  readonly ref: string;
  readonly message: string;
}

const AGGREGATE_REF = "<image-input>";
const REF_MAX_CHARS = 80;
const DETAIL_MAX_CHARS = 140;

/** Strip the loader's own `could not read image file "<path>": ` lead — the notice names the file itself. */
function causeWithoutPathLead(message: string): string {
  return message.replace(/^could not read (?:image|attachment) file "(?:\\.|[^"\\])*":\s*/u, "").trim();
}

function reasonOf(message: string): string {
  const cause = causeWithoutPathLead(message);
  if (/\bENOENT\b|no such file or directory/iu.test(cause)) {
    return "was not found";
  }
  if (/\bEACCES\b|\bEPERM\b|permission denied/iu.test(cause)) {
    return "could not be read (permission denied)";
  }
  return `could not be attached: ${safeTuiDetailText(cause, DETAIL_MAX_CHARS)}`;
}

/** The one-line system notice for a failed attachment. */
export function formatAttachmentFailure(failure: ImageAttachmentFailure): string {
  if (failure.ref === AGGREGATE_REF) {
    return `⚠ attachments not attached — ${safeTuiDetailText(failure.message, DETAIL_MAX_CHARS)}. Message held in composer; retry, remove the attachment, or send without it.`;
  }
  // A long path keeps its TAIL: the file name is the part the user needs to recognise.
  const redacted = safeTuiDetailText(failure.ref, Number.MAX_SAFE_INTEGER);
  const ref = redacted.length <= REF_MAX_CHARS ? redacted : `…${redacted.slice(-(REF_MAX_CHARS - 1))}`;
  return `⚠ attachment not attached — "${ref}" ${reasonOf(failure.message)}. Message held in composer; retry, remove the attachment, or send without it.`;
}

/** Backwards-compatible image-specific copy for callers that only accept images. */
export function formatImageAttachmentFailure(failure: ImageAttachmentFailure): string {
  if (failure.ref === AGGREGATE_REF) {
    return `⚠ images not attached — ${safeTuiDetailText(failure.message, DETAIL_MAX_CHARS)}. Message held in composer; retry, remove the image, or send without it.`;
  }
  const redacted = safeTuiDetailText(failure.ref, Number.MAX_SAFE_INTEGER);
  const ref = redacted.length <= REF_MAX_CHARS ? redacted : `…${redacted.slice(-(REF_MAX_CHARS - 1))}`;
  return `⚠ image not attached — "${ref}" ${reasonOf(failure.message)}. Message held in composer; retry, remove the image, or send without it.`;
}
