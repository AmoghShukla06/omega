import { redactApprovalVisibleText, redactVisibleCredentialAndPathText } from "../sensitive-text-redaction.js";
import { credentialValueMustBeHidden, isCredentialKeyName } from "../credential-value.js";
import { countAddedRedactionSpans, hasHiddenApprovalText, sanitizeExternalTerminalText, stringifyTerminalSafeJson } from "../terminal-text-sanitizer.js";
import { currentHeldSecretValues, currentHeldStoreSecretValues } from "../../connect/known-secret-values.js";
import { sanitizeApprovalText } from "../approval-visible-text.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiMessage, TuiThinking, TuiTool } from "./types.js";

/**
 * Longest failure cause rendered inline in the terminal. The protected diagnostic sink keeps 512
 * chars; the visible line is shorter so one failure can never push the transcript off screen.
 */
const TUI_ERROR_CAUSE_MAX_CHARS = 240;

/**
 * The redacted, single-line cause of a failure — the SAME derivation the protected lifecycle sink
 * records (`name: message` through `safeTuiText`), collapsed to one line and capped for the
 * terminal. Exported so the controller's lifecycle detail and its user-visible copy can never drift
 * apart: one redaction, one truncation rule, two sinks.
 */
export function safeTuiErrorDetail(error: unknown, maxChars = TUI_ERROR_CAUSE_MAX_CHARS): string {
  const raw = error instanceof Error
    ? `${error.name}: ${error.message.trim().length > 0 ? error.message : "no message"}`
    : `UnknownError: ${String(error)}`;
  return safeTuiDetailText(raw, maxChars);
}

/**
 * The shared redaction + one-line collapse + cap, for a cause that is ALREADY a rendered failure message
 * rather than a thrown value — a `ToolResult.error`, a provider `error` field.
 *
 * Split out so such a message keeps the SAME redaction and truncation rule as a thrown one without acquiring
 * a fabricated `UnknownError:` class name in front of a sentence that is already the diagnosis.
 * {@link safeTuiErrorDetail} keeps its own contract unchanged: it labels a thrown value, always.
 */
export function safeTuiDetailText(text: string, maxChars = TUI_ERROR_CAUSE_MAX_CHARS): string {
  const detail = safeTuiText(text).replace(/\s+/g, " ").trim();
  if (detail.length === 0) return "no cause reported";
  if (detail.length <= maxChars) return detail;
  // The ellipsis counts against `maxChars` too — a caller sizing a box asked about the TOTAL that
  // will render, not the content before the mark that says more was cut.
  const budget = Math.max(0, maxChars - ELLIPSIS.length);
  return `${truncateAtWordBoundary(detail, budget)}${ELLIPSIS}`;
}

const ELLIPSIS = "…";

/** Punctuation that only ever joined the words just removed — trimmed so a truncated cause never
 * dangles a promise the ellipsis already took (`"...with short,…"`). Whitespace too, so a trim that
 * lands on a space doesn't leave a gap before the mark. */
const DANGLING_JOIN_PUNCTUATION_RE = /[\s,;:\-–—]+$/u;

/**
 * Cut at the last space at or before `maxChars` instead of mid-word — a headline that ends
 * "...to the specifi…" reads as the product breaking, not as a deliberate summary. Only backs off to
 * that boundary when it keeps a reasonable share of the budget; one long unbroken token (a URL, a
 * hash, a stack of repeated characters) falls back to the plain hard cut rather than collapsing to
 * almost nothing. Either way, trailing join punctuation is stripped before the ellipsis is added.
 */
function truncateAtWordBoundary(text: string, maxChars: number): string {
  const slice = text.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > maxChars * 0.6 ? slice.slice(0, lastSpace) : slice;
  return cut.replace(DANGLING_JOIN_PUNCTUATION_RE, "");
}

/**
 * The last boundary before text controlled by a provider, tool, connector, or OS reaches Ink.
 *
 * The stable code correlates a failure with the protected diagnostic sink. It is NOT a diagnosis on
 * its own, so a caller that holds the exception passes it as `cause`: the cause crosses only after
 * `safeTuiErrorDetail` applies the exact redaction (`safeTuiText`) already required of every other
 * external string this module forwards — provider deltas, tool output, approval prompts — plus a
 * one-line cap. Credentials, URL userinfo, and machine-local credential paths are removed by that
 * pass; withholding the remaining sentence only leaves the operator with nothing to act on. Omitting
 * `cause` keeps the previous copy byte-identical.
 */
export function safeTuiError(code: string, action: string, cause?: unknown): string {
  const head = `${action} couldn't complete. [${code}]`;
  const tail = "Check the connection and configuration, then retry.";
  if (cause === undefined) return `${head} ${tail}`;
  // A STRING cause is an already-rendered failure message (a `ToolResult.error`); a thrown value gets the
  // `name: message` labelling. Both take the identical redaction, collapse, and cap.
  const detail = typeof cause === "string" ? safeTuiDetailText(cause) : safeTuiErrorDetail(cause);
  return `${head} ${detail}\n${managedRefusalAdvice(cause instanceof Error ? cause.message : String(cause)) ?? tail}`;
}

const CREDENTIAL_QUERY_PARAM_RE = /^(?:access_?token|api_?key|auth|key|passwd|password|secret|sig|signature|token)$/iu;

function looksLikeFilesystemPath(value: string): boolean {
  if (/^(?:\.\.?\/|~\/|[A-Za-z]:[\\/]|\\\\)/u.test(value)) return true;
  if (value.startsWith("/") && !/[+=\s]/u.test(value)) {
    const segments = value.slice(1).split("/").filter((s) => s.length > 0);
    if (segments.length >= 2 && segments.every((seg) => /^[A-Za-z0-9._-]+$/u.test(seg))) {
      // Distinguish Unix paths (`/home/dev/.ssh/id_ed25519`) from random mixed-case tokens.
      const hasFileExtension = /\.[A-Za-z0-9]{1,8}$/u.test(segments[segments.length - 1] ?? "");
      const mostlyLowercase = segments.every((seg) => seg === seg.toLowerCase());
      if (hasFileExtension || mostlyLowercase) return true;
    }
  }
  return false;
}

function looksLikeCredentialFreeUrl(value: string): boolean {
  if (!/^https?:\/\/\S+$/iu.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.username.length > 0 || parsed.password.length > 0) return false;
    for (const [param] of parsed.searchParams.entries()) {
      if (CREDENTIAL_QUERY_PARAM_RE.test(param)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether an ambient environment secret value is safe to string-replace in live terminal prose and
 * approval cards without corrupting ordinary words, filesystem paths, credential-free URLs, or
 * plain development identifiers (for example `POSTGRES_PASSWORD=postgres`,
 * `TLS_PRIVATE_KEY=./certs/server-key.pem`, `SSH_PRIVATE_KEY=/home/dev/.ssh/id_ed25519`,
 * `OAUTH_TOKEN=https://auth.example.com/oauth/token`, `DB_PASSWORD=my-local-development-db`,
 * `REDIS_PASSWORD=redis_dev_01`).
 */
export function isSafeForLiveTerminalMasking(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 12) return false;
  if (/^[0-9]+$/u.test(trimmed)) return false;
  if (looksLikeFilesystemPath(trimmed)) return false;
  if (looksLikeCredentialFreeUrl(trimmed)) return false;
  if (/^[A-Za-z]+$/u.test(trimmed)) {
    if (trimmed.length < 24) return false;
    // Allow high-entropy random mixed-case alpha tokens, never ordinary words or TitleCase.
    let transitions = 0;
    for (let i = 1; i < trimmed.length; i += 1) {
      const prevUpper = trimmed.charCodeAt(i - 1) >= 65 && trimmed.charCodeAt(i - 1) <= 90;
      const currUpper = trimmed.charCodeAt(i) >= 65 && trimmed.charCodeAt(i) <= 90;
      if (prevUpper !== currUpper) transitions += 1;
    }
    return transitions >= 4;
  }
  // Plain lowercase hyphen/underscore labels (e.g. `my-local-development-db`) or short
  // lowercase labels with a small numeric suffix (e.g. `redis_dev_01`).
  if (/^[a-z]+(?:[-_][a-z]+)+$/u.test(trimmed)) return false;
  if (trimmed.length < 24 && /^[a-z]+(?:[-_][a-z]+)+(?:[-_][0-9]{1,3})$/u.test(trimmed)) return false;
  const hasLower = /[a-z]/u.test(trimmed);
  const hasUpper = /[A-Z]/u.test(trimmed);
  const hasDigit = /[0-9]/u.test(trimmed);
  const hasSymbol = /[^A-Za-z0-9]/u.test(trimmed);
  const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0);
  if (classes < 2) return false;
  if (!hasDigit && !hasSymbol && /^[A-Z][a-z]+$/u.test(trimmed)) return false;
  return true;
}

function liveMaskedSecretValues(): readonly string[] {
  const storeSecrets = new Set(currentHeldStoreSecretValues());
  return currentHeldSecretValues().filter(
    (value) => (storeSecrets.has(value) && value.trim().length >= 12) || isSafeForLiveTerminalMasking(value)
  );
}

function maskHeldSecretValues(value: string, heldValues: readonly string[]): string {
  if (heldValues.length === 0 || value.length < 12) return value;
  const sorted = heldValues.length > 1 ? [...heldValues].sort((a, b) => b.length - a.length) : heldValues;
  let out = value;
  for (const secret of sorted) {
    if (secret.length >= 12 && out.includes(secret)) {
      out = out.split(secret).join("[redacted-key]");
    }
  }
  return out;
}

/**
 * If `text` ends with a non-empty strict prefix of any held secret value, return the earliest index
 * where such a prefix starts so chunked streaming waits before emitting a split credential.
 */
function incompleteHeldSecretTailStart(text: string, heldValues: readonly string[]): number {
  const n = text.length;
  if (n === 0 || heldValues.length === 0) return n;
  let earliest = n;
  for (const secret of heldValues) {
    if (secret.length < 12) continue;
    const maxLen = Math.min(secret.length - 1, n);
    for (let len = maxLen; len >= 1; len -= 1) {
      const start = n - len;
      if (start >= earliest) break;
      if (text.endsWith(secret.slice(0, len))) {
        earliest = start;
        break;
      }
    }
  }
  return earliest;
}

function redactVisibleTextWithCount(value: string, maskLocalPaths = true): { readonly text: string; readonly maskedSpans: number } {
  const shaped = maskLocalPaths ? redactVisibleCredentialAndPathText(value) : redactApprovalVisibleText(value);
  const text = maskHeldSecretValues(shaped, liveMaskedSecretValues());
  const counted = countAddedRedactionSpans(value, text);
  return { text, maskedSpans: text !== value && counted === 0 ? 1 : counted };
}

/**
 * Redact a parsed receipt by SHAPE, not by key name alone.
 *
 * A key that names a credential is evidence, so its value is still hidden unless
 * `credential-value.ts` can prove the value harmless — a `<placeholder>`, a path, a number, a
 * protocol id. Hiding on the name alone replaced `/readiness`'s 327 `token` placeholders with
 * `[redacted]` and collapsed a whole `credentials` inventory to one word (OMEGA-QA-040).
 *
 * A non-credential key still recurses and still passes every string through the free-text pass, so
 * a key blob under an innocuous name is caught by the prefix/JWT rules regardless.
 */
function redactJsonValue(value: unknown, key?: string, masked?: { count: number }, maskLocalPaths = true): unknown {
  if (typeof value === "string") {
    if (key !== undefined && isCredentialKeyName(key) && credentialValueMustBeHidden(value)) {
      if (masked !== undefined && countAddedRedactionSpans(value, "[redacted]") > 0) {
        masked.count += 1;
      }
      return "[redacted]";
    }
    const next = redactVisibleTextWithCount(value, maskLocalPaths);
    if (masked !== undefined) masked.count += next.maskedSpans;
    return next.text;
  }
  if (Array.isArray(value)) {
    // The key travels into the array so `"credentials": ["sk-…"]` is judged like a bare value.
    return value.map((item) => redactJsonValue(item, key, masked, maskLocalPaths));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        redactJsonValue(entryValue, entryKey, masked, maskLocalPaths)
      ])
    );
  }
  return value;
}

function safeTuiTextDetailed(value: string, maskLocalPaths = true): { readonly text: string; readonly maskedSpans: number } {
  const sanitized = sanitizeExternalTerminalText(value);
  const trimmed = sanitized.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const masked = { count: 0 };
      const jsonText = stringifyTerminalSafeJson(redactJsonValue(parsed, undefined, masked, maskLocalPaths), sanitized.includes("\n") ? 2 : undefined);
      return { text: jsonText, maskedSpans: masked.count };
    } catch {
      // Non-JSON external text follows the normal free-text redaction path.
    }
  }
  return redactVisibleTextWithCount(sanitized, maskLocalPaths);
}

/** Sanitize text that is expected to be user-visible, including successful external tool output. */
export function safeTuiText(value: string): string {
  return safeTuiTextDetailed(value).text;
}

function safeMessage(message: TuiMessage): TuiMessage {
  return { ...message, text: safeTuiText(message.text) };
}

function safeTool(tool: TuiTool): TuiTool {
  return {
    ...tool,
    ...(tool.detail !== undefined ? { detail: safeTuiText(tool.detail) } : {}),
    ...(tool.output !== undefined ? { output: safeTuiText(tool.output) } : {}),
    ...(tool.executionTarget !== undefined ? { executionTarget: safeTuiText(tool.executionTarget) } : {}),
    // `raw` is already sanitized at the preview seam and is valid JSON, where safeTuiText is idempotent.
    ...(tool.raw !== undefined ? { raw: safeTuiText(tool.raw) } : {})
  };
}

const safeApprovalText = (value: string) => safeTuiTextDetailed(sanitizeApprovalText(value), false);

function safeApproval(request: TuiApprovalRequest): TuiApprovalRequest {
  // Approval prompts must mask credential values only, never target or home file paths.
  const command = safeApprovalText(request.command);
  const risk = safeApprovalText(request.risk);
  const factor = request.factor !== undefined ? safeApprovalText(request.factor) : undefined;
  const detail = request.detail !== undefined ? safeApprovalText(request.detail) : undefined;
  const kind = request.kind !== undefined ? safeApprovalText(request.kind) : undefined;
  const origin = request.origin !== undefined
    ? (request.decisionDisplay !== undefined
        ? redactVisibleTextWithCount(request.origin, false)
        : safeApprovalText(request.origin))
    : undefined;
  const executionTarget = request.executionTarget !== undefined ? safeApprovalText(request.executionTarget) : undefined;
  const maskedSpans =
    command.maskedSpans +
    risk.maskedSpans +
    (factor?.maskedSpans ?? 0) +
    (detail?.maskedSpans ?? 0) +
    (kind?.maskedSpans ?? 0) +
    (origin?.maskedSpans ?? 0) +
    (executionTarget?.maskedSpans ?? 0);
  const totalMaskedSpans = Math.max(request.maskedSpanCount ?? 0, maskedSpans);
  return {
    ...request,
    ...(hasHiddenApprovalText([request.command, request.origin, request.executionTarget, request.risk, request.factor, request.detail, request.kind, request.takeover?.loginUrl])
      || hasHiddenApprovalText(request.takeover?.loginUrl, true)
      ? { hasHiddenControlCharacters: true } : {}),
    ...(totalMaskedSpans > 0 ? { maskedSpanCount: totalMaskedSpans } : {}),
    command: command.text,
    risk: risk.text,
    ...(origin !== undefined ? { origin: origin.text } : {}),
    ...(executionTarget !== undefined ? { executionTarget: executionTarget.text } : {}),
    ...(factor !== undefined ? { factor: factor.text } : {}),
    // The card's body (an edit's diff, a server's context line) renders on screen too — it gets the
    // same escape stripping and secret/path redaction as the command above it.
    ...(detail !== undefined ? { detail: detail.text } : {}),
    ...(kind !== undefined ? { kind: kind.text } : {})
  };
}

function safeStatus<T extends object>(status: T): T {
  return {
    ...status,
    ...("statusLabel" in status && typeof status.statusLabel === "string" ? { statusLabel: safeTuiText(status.statusLabel) } : {})
  };
}

/**
 * Stateful streaming sanitizer for chunked terminal deltas.
 *
 * Provider streams deliver arbitrary byte/character boundaries, so an ANSI escape sequence such as
 * `\x1b[31m`, `\x1b[?1049l`, or `\x1b]0;title\x07` can arrive split across two `onStreamDelta`
 * chunks (`"\x1b"` followed by `"[31m"`). Stateless per-chunk sanitization strips the lone `\x1b`
 * and leaks the `[31m` / `]0;title` tail as literal screen garbage. This filter holds back any
 * incomplete trailing escape sequence (or trailing `\r` that may pair with `\n`) until the next
 * chunk completes it, with strict length bounds so an unterminated sequence never stalls output.
 */
const MAX_PENDING_CSI_LEN = 64;
const MAX_PENDING_STRING_SEQ_LEN = 256;

export interface StreamTerminalSanitizer {
  push(chunk: string): string;
  flush(): string;
  reset(): void;
}

function incompleteEscapeTailStart(text: string): number {
  const n = text.length;
  if (n === 0) return n;

  // Check if the tail ends with a lone CR (could be first byte of a split CRLF).
  if (text.charCodeAt(n - 1) === 0x0d) {
    return n - 1;
  }

  // Scan back within our bounded escape window for the last ESC (0x1b) or C1 introducer (0x90/0x98/0x9b/0x9d-0x9f).
  const scanFloor = Math.max(0, n - MAX_PENDING_STRING_SEQ_LEN);
  let lastEsc = -1;
  for (let i = n - 1; i >= scanFloor; i -= 1) {
    const c = text.charCodeAt(i);
    if (c === 0x1b || c === 0x9b || c === 0x90 || c === 0x98 || (c >= 0x9d && c <= 0x9f)) {
      lastEsc = i;
      break;
    }
  }
  if (lastEsc < 0) return n;

  const tail = text.slice(lastEsc);
  const first = tail.charCodeAt(0);

  // Lone ESC at end of chunk.
  if (first === 0x1b && tail.length === 1) return lastEsc;

  // CSI sequence: ESC [ or C1 0x9b followed by parameter/intermediate bytes without a final byte (@-~).
  if ((first === 0x1b && tail.charCodeAt(1) === 0x5b) || first === 0x9b) {
    const bodyStart = first === 0x1b ? 2 : 1;
    if (tail.length <= MAX_PENDING_CSI_LEN) {
      let complete = false;
      let valid = true;
      for (let i = bodyStart; i < tail.length; i += 1) {
        const b = tail.charCodeAt(i);
        if (b >= 0x40 && b <= 0x7e) { complete = true; break; }
        if (b < 0x20 || b > 0x3f) { valid = false; break; }
      }
      if (valid && !complete) return lastEsc;
    }
    return n;
  }

  // String sequences: OSC (ESC ] / 0x9d), DCS (ESC P / 0x90), SOS (ESC X / 0x98), PM (ESC ^ / 0x9e), APC (ESC _ / 0x9f).
  const isStringIntro = (first === 0x1b && (
    tail.charCodeAt(1) === 0x5d || tail.charCodeAt(1) === 0x50 ||
    tail.charCodeAt(1) === 0x58 || tail.charCodeAt(1) === 0x5e || tail.charCodeAt(1) === 0x5f
  )) || first === 0x90 || first === 0x98 || (first >= 0x9d && first <= 0x9f);
  if (isStringIntro) {
    if (tail.length < MAX_PENDING_STRING_SEQ_LEN) {
      const bodyStart = first === 0x1b ? 2 : 1;
      let terminated = false;
      for (let i = bodyStart; i < tail.length; i += 1) {
        const b = tail.charCodeAt(i);
        if (b === 0x07 || b === 0x9c) { terminated = true; break; }
        if (b === 0x1b && i + 1 < tail.length && tail.charCodeAt(i + 1) === 0x5c) { terminated = true; break; }
      }
      if (!terminated) return lastEsc;
    }
    return n;
  }

  // Short ESC with intermediate bytes (0x20-0x2f) awaiting final byte (0x30-0x7e).
  if (first === 0x1b && tail.length < 8) {
    let allIntermediate = true;
    for (let i = 1; i < tail.length; i += 1) {
      const b = tail.charCodeAt(i);
      if (b < 0x20 || b > 0x2f) { allIntermediate = false; break; }
    }
    if (allIntermediate) return lastEsc;
  }

  return n;
}

export function createStreamTerminalSanitizer(): StreamTerminalSanitizer {
  let pending = "";
  return {
    push(chunk: string): string {
      if (chunk.length === 0) return "";
      const combined = pending + chunk;
      const escCut = incompleteEscapeTailStart(combined);
      const secretCut = incompleteHeldSecretTailStart(combined, liveMaskedSecretValues());
      const cut = Math.min(escCut, secretCut);
      const ready = combined.slice(0, cut);
      pending = combined.slice(cut);
      return ready.length > 0 ? safeTuiText(ready) : "";
    },
    flush(): string {
      if (pending.length === 0) return "";
      const tail = pending;
      pending = "";
      return safeTuiText(tail);
    },
    reset(): void {
      pending = "";
    }
  };
}

/** Wrap an event sink once so every controller-originated render path receives the same treatment. */
export function safeTuiHandlers(handlers: TuiEventHandlers): TuiEventHandlers {
  const streamSanitizer = createStreamTerminalSanitizer();
  const flushPendingStream = (): void => {
    const tail = streamSanitizer.flush();
    if (tail.length > 0) {
      handlers.onStreamDelta(tail);
    }
  };
  return {
    ...handlers,
    onMessage: (message) => {
      const disposition = message.liveStream ?? (message.role === "assistant" ? "discard" : "keep");
      if (disposition === "fold") {
        flushPendingStream();
      } else if (disposition === "discard") {
        streamSanitizer.reset();
      }
      handlers.onMessage(safeMessage(message));
    },
    onStreamDelta: (text) => {
      const safe = streamSanitizer.push(text);
      if (safe.length > 0) {
        handlers.onStreamDelta(safe);
      }
    },
    onStreamEnd: () => {
      flushPendingStream();
      handlers.onStreamEnd();
    },
    onTool: (tool) => {
      flushPendingStream();
      handlers.onTool(safeTool(tool));
    },
    onThinking: (thinking: TuiThinking) => handlers.onThinking({ ...thinking, text: safeTuiText(thinking.text) }),
    onStatus: (status) => handlers.onStatus(safeStatus(status)),
    onApproval: (request) => handlers.onApproval(safeApproval(request)),
    onExit: () => {
      streamSanitizer.reset();
      handlers.onExit();
    }
  };
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { managedRefusalAdvice } from "../managed-settings.js";
