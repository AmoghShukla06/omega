/**
 * internal routing and verification receipt lines stay out of default chat output.
 *
 * Slash-command receipts end with a workflow cockpit line (`workflow: task-tree: expected no; called no |
 * inspect=/route last --json | control=...`) and write turns end with a verify-tree one-liner
 * (`verify[fast] WARN · 3/4 checks · missing-verification-signal`). A new user cannot act on either, and
 * "WARN" reads like a failed answer. Both are shown only when the operator asks for them with `/verbose`
 * or `OMEGA_DEBUG=1`; `--json` output and `/route last --json` keep every receipt field unchanged.
 *
 * Only text the receipt emitters produced is ever dropped. The verify-tree one-liner is gated where it is
 * written (`verifyTreeReceiptLineForChat`, `verifyTreeReceiptMessage`), so the output filter never matches it.
 * The cockpit text is recorded by its one formatter (`formatWorkflowCockpitSummary` calls
 * `noteDebugReceiptText`), and the filter drops a line only when the whole line is a recorded text behind
 * its indent and an optional fixed label (`workflow:`, `cockpit`, `- `, …). A line that merely looks like a receipt (a
 * model-proposed command on an approval card, a plan preview, answer text) is never dropped.
 */

import type { ChatCommandIo, ChatOutputStream } from "./types.js";

const ANSI_SGR = /\x1b\[[0-9;]*m/gu;

/**
 * The raw workflow cockpit tail (`| inspect=/route last --json | control=/route …`). The user-term form that
 * screens print on purpose (`| details=… | change=/route`) is not matched.
 */
const COCKPIT_LINE = /\|\s*inspect=\/route last --json\s*\|\s*control=\S/u;
/**
 * The fixed labels the receipt surfaces print before the cockpit text (`workflow:`, `Workflow:`, `workflow   :`,
 * `Prior workflow:`, `cockpit`, `Cockpit:`, `- `). A closed list: a free word in front (`reboot workflow: …`) is not a label.
 */
const RECEIPT_LABEL = /^(?:-|(?:prior\s+)?workflow\s*:?|cockpit\s*:?)\s*/iu;
/** Cockpit texts the formatter produced, most recent last; bounded so a long session cannot grow it. */
const emittedReceiptTexts = new Set<string>();
const EMITTED_RECEIPT_TEXT_LIMIT = 256;

/** Record a cockpit text its formatter produced, so the filter may drop it; returns the text unchanged. */
export function noteDebugReceiptText(text: string): string {
  const key = text.trim();
  emittedReceiptTexts.delete(key);
  emittedReceiptTexts.add(key);
  if (emittedReceiptTexts.size > EMITTED_RECEIPT_TEXT_LIMIT) {
    const oldest = emittedReceiptTexts.values().next().value;
    if (oldest !== undefined) emittedReceiptTexts.delete(oldest);
  }
  return text;
}

/** True for one rendered line that is, whole, a cockpit receipt line the formatter produced. */
export function isDebugReceiptLine(line: string): boolean {
  const plain = line.replace(ANSI_SGR, "").trim();
  if (!COCKPIT_LINE.test(plain)) return false;
  if (emittedReceiptTexts.has(plain)) return true;
  const label = RECEIPT_LABEL.exec(plain);
  return (
    label !== null && label[0].length > 0 && emittedReceiptTexts.has(plain.slice(label[0].length))
  );
}

/** Remove internal receipt lines from rendered chat text; text with none is returned unchanged. */
export function stripDebugReceiptLines(text: string): string {
  if (!text.includes("inspect=")) return text;
  const lines = text.split("\n");
  const kept = lines.filter((line) => !isDebugReceiptLine(line));
  return kept.length === lines.length ? text : kept.join("\n");
}

/** `OMEGA_DEBUG` turns the receipt lines on for the whole session. */
export function omegaDebugEnabled(
  env: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  const value = env?.["OMEGA_DEBUG"]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

/** Whether internal receipt lines are shown: `/verbose` is on, or `OMEGA_DEBUG` is set. */
export function debugReceiptLinesEnabled(input: {
  readonly verbose: boolean;
  readonly env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> | undefined;
}): boolean {
  return input.verbose || omegaDebugEnabled(input.env);
}

/**
 * Wrap a chat io so every write drops internal receipt lines while `showDebug()` is false. Each write is
 * filtered on its own: receipts are written whole. Approval and consent prompts never write through this io;
 * they use the session's unfiltered `promptIo`.
 */
export function withDebugReceiptFilter<Io extends ChatCommandIo>(
  io: Io,
  showDebug: () => boolean,
): Io {
  const stdout: ChatOutputStream = io.stdout ?? process.stdout;
  // Terminal shape is read live, so a resize still reaches every surface that sizes its output. An absent
  // field stays undefined, which every reader already treats as "ask process.stdout".
  const filtered = {
    get isTTY() {
      return stdout.isTTY;
    },
    get columns() {
      return stdout.columns;
    },
    write: ((value: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof value !== "string" || showDebug()) {
        return (stdout.write as (...args: unknown[]) => boolean)(value, ...rest);
      }
      const kept = stripDebugReceiptLines(value);
      if (kept.length === 0) {
        const callback = rest.find((arg): arg is () => void => typeof arg === "function");
        callback?.();
        return true;
      }
      return (stdout.write as (...args: unknown[]) => boolean)(kept, ...rest);
    }) as ChatOutputStream["write"],
  } as ChatOutputStream;
  return { ...io, stdout: filtered };
}

/** The one plain sentence a failed verification gets in default output. */
export function formatVerificationFailureSentence(receipt: {
  readonly verdict: string;
  readonly checksTotal: number;
  readonly checksPassed: number;
}): string | undefined {
  if (receipt.verdict !== "fail") return undefined;
  if (receipt.checksTotal === 0) return "Couldn't verify this answer: no check ran.";
  const failed = receipt.checksTotal - receipt.checksPassed;
  return `Couldn't verify this answer: ${failed} of ${receipt.checksTotal} checks failed (/verify status shows the checks).`;
}

/** What the verify-tree receipt lines read. */
interface VerifyTreeReceiptView {
  readonly verdict: string;
  readonly checksTotal: number;
  readonly checksPassed: number;
  readonly summaryLine: string;
  readonly findings?: readonly { readonly code?: string; readonly notice?: string; readonly fact?: string }[];
}

/**
 * The one sentence default output gets: a failure, else a warning that bears on whether the answer is true. A
 * warning adds nothing beside the independent check's own caveat, which already says the answer is unconfirmed.
 */
function verificationSentence(receipt: VerifyTreeReceiptView, besideCaveat: boolean): string | undefined {
  return (
    formatVerificationFailureSentence(receipt) ??
    (besideCaveat ? undefined : receipt.findings?.find((finding) => finding.notice !== undefined)?.notice)
  );
}

/** Line mode: the verify-tree one-liner under /verbose or OMEGA_DEBUG; otherwise a failure or a warning about the answer, as one sentence. */
export function verifyTreeReceiptLineForChat(
  receipt: VerifyTreeReceiptView,
  showDebug: boolean,
  besideCaveat = false,
): string | undefined {
  return showDebug ? receipt.summaryLine : verificationSentence(receipt, besideCaveat);
}

/** Findings that a passing check misled: a one-shot run prints these, since nobody can ask it for `/verify status`. */
const MISLEADING_CHECK: ReadonlySet<string> = new Set(["check-output-counts-failure", "test-files-changed"]);

/** One-shot: the sentence that says a passing check does not back this answer, or `undefined`. */
export function misleadingCheckLine(receipt: VerifyTreeReceiptView | undefined): string | undefined {
  return receipt?.findings
    ?.find((finding) => finding.notice !== undefined && MISLEADING_CHECK.has(finding.code ?? ""))
    ?.notice?.replace(" (/verify status shows the checks)", "");
}

/**
 * The line that names the existing test files a turn changed, shown to everyone whatever the verdict: a passing test
 * means less when the same turn edited it. Undefined when there is none, or the turn's sentence already names them.
 */
export function changedTestFilesLine(
  receipt: VerifyTreeReceiptView | undefined,
  showDebug: boolean,
  besideCaveat: boolean,
): string | undefined {
  const finding = receipt?.findings?.find((candidate) => candidate.fact !== undefined);
  if (receipt === undefined || finding === undefined) return undefined;
  const named = !showDebug && verificationSentence(receipt, besideCaveat) === finding.notice;
  return named && finding.notice !== undefined ? undefined : finding.fact;
}

/** Full screen: drop receipt lines from a slash command's transcript text unless /verbose or OMEGA_DEBUG is on. */
export function stripDebugReceiptLinesUnless(
  text: string,
  input: Parameters<typeof debugReceiptLinesEnabled>[0],
): string {
  if (debugReceiptLinesEnabled(input)) return text;
  const stripped = stripDebugReceiptLines(text);
  return stripped === text ? text : stripped.replace(/\n{3,}/gu, "\n\n").replace(/\n+$/u, "");
}

/**
 * Full screen: the verify-tree message. A failure, or a warning about the answer, is one plain sentence everyone
 * sees; any other verdict is the one-liner, shown only under /verbose (or always with OMEGA_DEBUG).
 */
export function verifyTreeReceiptMessage(
  receipt: VerifyTreeReceiptView,
  env: Parameters<typeof omegaDebugEnabled>[0],
  besideCaveat = false,
): { readonly text: string; readonly verboseOnly?: true } {
  if (omegaDebugEnabled(env)) return { text: receipt.summaryLine };
  const sentence = verificationSentence(receipt, besideCaveat);
  return sentence !== undefined
    ? { text: sentence }
    : { text: receipt.summaryLine, verboseOnly: true };
}
