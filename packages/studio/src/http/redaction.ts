// Manifest env values are for execution only. Should a tool or model output echo one back, it is replaced
// in every body this server sends (JSON, HTML and event streams), in its raw and its JSON-escaped form.
// Ordinary manifest values keep core's 8-character floor; explicit inline LangGraph values use a 4-character floor.

import { REDACTED_PLACEHOLDER, redactSecretsInText } from "@omega/core";
import { ownField, regExpMatchAll, regExpReplace, regExpReplacer } from "../own-fields.js";

/** The shortest manifest env value Studio replaces in what it sends; `omega dev --help` states the same floor. */
export const STUDIO_MIN_REDACTED_LENGTH = 8;
/** Inline values below this floor are not masked; short patterns can corrupt ordinary response data. */
export const STUDIO_MIN_INLINE_REDACTED_LENGTH = 4;

export type StudioRedactor = ((text: string) => string) & {
  /** When present: masks the current ordinary forms (8+ characters), for keys, identifiers and discriminants. */
  readonly ordinary?: (text: string) => string;
  /** Masks a clipped value without emitting a possible secret fragment at its end. */
  readonly clippedPrefix?: (text: string) => string;
};

const PROTOCOL_DISCRIMINANTS = new Set(["kind", "type", "status", "phase", "mode", "protocol"]);

/** Raw and JSON-escaped forms, longest first. Empty values are never replacement patterns. */
export function secretForms(values: readonly string[], minimumLength = STUDIO_MIN_REDACTED_LENGTH): string[] {
  return [...new Set(values.filter((value) => value.length >= Math.max(1, minimumLength))
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))]
    .sort((a, b) => b.length - a.length);
}

function redactorForForms(forms: readonly string[]): StudioRedactor {
  if (forms.length === 0) return (text) => text;
  // One pass: a short inline value such as "red" must not replace text inside a placeholder we just emitted.
  const alternatives = [...new Set([REDACTED_PLACEHOLDER, ...forms])].sort((a, b) => b.length - a.length)
    .map((form) => regExpReplace(form, /[.*+?^${}()|[\]\\]/g, "\\$&"));
  return regExpReplacer(new RegExp(alternatives.join("|"), "g"), () => REDACTED_PLACEHOLDER);
}

export function createExactValueRedactor(values: readonly string[]): StudioRedactor {
  return redactorForForms(secretForms(values));
}

/**
 * Every manifest env value one session has seen. Values are only ever added: a value a save rotated out stays
 * a secret (runs that echoed it are still served), and a value a worker announced before its code ran is
 * redacted even when that worker never finishes loading.
 */
export class StudioSecretValues implements StudioSecretSet {
  private readonly known = new Set<string>();
  private readonly exact = new Set<string>();
  private redactor: StudioRedactor = (text) => text;
  private ordinaryRedactor: StudioRedactor = (text) => text;
  private knownForms: readonly string[] = [];
  private readonly addedListeners = new Set<(values: readonly string[], exactValues: readonly string[]) => void>();

  constructor(values: readonly string[] = [], exactValues: readonly string[] = []) { this.add(values, exactValues); }

  /** Adds values or promotes existing values to the inline masking floor; true when either set grew. */
  add(values: readonly string[], exactValues: readonly string[] = []): boolean {
    const before = this.known.size + this.exact.size;
    const grown: string[] = [], grownExact: string[] = [];
    for (const value of values) if (!this.known.has(value)) { this.known.add(value); grown.push(value); }
    for (const value of exactValues) {
      if (!this.known.has(value)) this.known.add(value);
      if (!this.exact.has(value)) { this.exact.add(value); grownExact.push(value); }
    }
    if (this.known.size + this.exact.size === before) return false;
    for (const listener of this.addedListeners) listener(grown, grownExact);
    this.knownForms = [...new Set([...secretForms([...this.known]), ...secretForms([...this.exact], STUDIO_MIN_INLINE_REDACTED_LENGTH)])]
      .sort((a, b) => b.length - a.length);
    this.redactor = redactorForForms(this.knownForms);
    this.ordinaryRedactor = redactorForForms(this.knownForms.filter((form) => form.length >= STUDIO_MIN_REDACTED_LENGTH));
    return true;
  }

  values(): readonly string[] { return [...this.known]; }

  /**
   * Calls `listener` with the values each later `add` adds (the ordinary ones, and the ones newly at the inline floor). The server
   * stores them in its deployment's shared mask set this way (runs/postgres-secret-masks.ts). Returns the unsubscribe.
   */
  onAdded(listener: (values: readonly string[], exactValues: readonly string[]) => void): () => void {
    this.addedListeners.add(listener);
    return () => { this.addedListeners.delete(listener); };
  }

  exactValues(): readonly string[] { return [...this.exact]; }

  forms(): readonly string[] { return this.knownForms; }

  readonly redact: StudioRedactor = Object.assign((text: string) => this.redactor(text),
    { ordinary: (text: string) => this.ordinaryRedactor(text), clippedPrefix: (text: string) => new StudioStreamRedactor(this).push(text) });
}

/** The values a stream of text is redacted against: their forms, and the redactor every body passes. */
export interface StudioSecretSet {
  forms(): readonly string[];
  readonly redact: StudioRedactor;
}

/** Masks served JSON string values without changing keys, identifiers, discriminants or the source object. */
export function redactStudioValue<T>(value: T, secrets: StudioSecretSet | StudioRedactor | undefined): T {
  if (secrets === undefined || (typeof secrets !== "function" && secrets.forms().length === 0)) return value;
  const redact = typeof secrets === "function" ? secrets : secrets.redact;
  // Only the short inline forms (below the ordinary 8-character floor) spare keys, identifiers and discriminants,
  // where they could corrupt protocol data; every ordinary form is masked everywhere, keys included, as before.
  // A set's own `ordinary` redactor is built from these same forms; a set without one gets one built here.
  const ordinary = Object.hasOwn(redact, "ordinary") ? ownField(redact, "ordinary") : undefined;
  const full = typeof ordinary === "function" ? ordinary : typeof secrets === "function" ? redact
    : redactorForForms(secrets.forms().filter((form) => form.length >= STUDIO_MIN_REDACTED_LENGTH));
  const clippedPrefix = typeof secrets === "function" ? secrets.clippedPrefix ?? redact
    : (text: string) => new StudioStreamRedactor(secrets).push(text);
  const visit = (item: unknown, identity = false): unknown => {
    if (typeof item === "string") return identity ? full(item) : redact(item);
    if (Array.isArray(item)) return item.map((field) => visit(field, identity));
    if (item !== null && typeof item === "object") {
      const clipped = Object.hasOwn(item, "studioTruncated") && (item as { studioTruncated: unknown }).studioTruncated === true;
      return Object.fromEntries(Object.entries(item).map(([key, field]) => [full(key),
        clipped && key === "answer" && typeof field === "string" ? clippedPrefix(field) : visit(field, key === "id" || key.endsWith("Id") || key.endsWith("Ids") || PROTOCOL_DISCRIMINANTS.has(key))
      ]));
    }
    return item;
  };
  return visit(value) as T;
}

/**
 * Redaction across the pieces of one streamed text (a model answer's deltas, each sent as it arrives). A value
 * split over two pieces is whole in neither, so the per-body redactor would pass both halves. `push` returns a
 * piece's text up to the earliest point where a value could still be starting (or a whole one crosses it),
 * redacted, and holds the rest for the next piece; `flush` returns what is held when the stream ends. No value
 * crosses from one returned text into the next, and with no value in sight every piece comes back as it was.
 */
export class StudioStreamRedactor {
  private held = "";
  private hidden = false;

  /**
   * `maxHeldBytes`: past this many held bytes the held tail is dropped and the rest of the stream is hidden (every
   * later `push` and `flush` returns ""), so a long tail is never released raw. Unlimited by default.
   */
  constructor(private readonly secrets: StudioSecretSet, private readonly maxHeldBytes = Number.POSITIVE_INFINITY) {}

  push(piece: string): string {
    if (this.hidden) return "";
    const text = this.held + piece;
    const forms = this.secrets.forms();
    let cut = text.length;
    // The earliest start of a value that the next piece could complete: what follows it is a proper prefix of one.
    const longest = forms.reduce((max, form) => Math.max(max, form.length), 0);
    for (let at = Math.max(0, text.length - longest + 1); at < text.length; at += 1) {
      const tail = text.slice(at);
      if (forms.some((form) => form.length > tail.length && form.startsWith(tail))) { cut = at; break; }
    }
    // A whole value may not cross the cut either (a short value that begins a longer one): move the cut to its start.
    for (let moved = true; moved;) {
      moved = false;
      for (const form of forms) {
        for (let at = text.indexOf(form, Math.max(0, cut - form.length + 1)); at !== -1 && at < cut; at = text.indexOf(form, at + 1)) {
          if (at + form.length > cut) { cut = at; moved = true; break; }
        }
      }
    }
    this.held = text.slice(cut);
    if (Buffer.byteLength(this.held, "utf8") > this.maxHeldBytes) { this.held = ""; this.hidden = true; }
    return this.secrets.redact(text.slice(0, cut));
  }

  flush(): string {
    if (this.hidden) return "";
    const rest = this.held;
    this.held = "";
    return this.secrets.redact(rest);
  }
}

const UNKNOWN_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|token)\s*[:=]\s*)(["'])([^"'\r\n]{8,})\2/gi
];

/** What {@link UNKNOWN_CREDENTIAL_PATTERNS} find in `text`: the values, without the name and the quote before them. */
function credentialSpans(text: string): Array<readonly [start: number, end: number]> {
  return UNKNOWN_CREDENTIAL_PATTERNS.flatMap((pattern) => regExpMatchAll(text, pattern).map(({ 0: match, 1: name = "", 2: quote = "", index }) =>
    [index + name.length + quote.length, index + match.length - quote.length] as const));
}

/**
 * Redacts unknown credential-shaped text (bearer headers, API keys, and quoted secret assignments)
 * using core's secret redactor plus Studio's credential patterns.
 */
export function redactUnknownCredentials(text: string): string {
  let out = redactSecretsInText(text, { find: credentialSpans });
  out = regExpReplace(out, UNKNOWN_CREDENTIAL_PATTERNS[0]!, `$1${REDACTED_PLACEHOLDER}`);
  out = regExpReplace(out, UNKNOWN_CREDENTIAL_PATTERNS[1]!, `$1$2${REDACTED_PLACEHOLDER}$2`);
  return out;
}

/** Recursively redacts unknown credentials from string values in a Studio trace/log payload without altering keys or protocol discriminants. */
export function redactUnknownCredentialsInValue<T>(value: T): T {
  const visit = (item: unknown, identity = false): unknown => {
    if (typeof item === "string") return identity ? item : redactUnknownCredentials(item);
    if (Array.isArray(item)) return item.map((field) => visit(field, identity));
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item).map(([key, field]) => [
          key,
          visit(field, key === "id" || key.endsWith("Id") || key.endsWith("Ids") || PROTOCOL_DISCRIMINANTS.has(key))
        ])
      );
    }
    return item;
  };
  return visit(value) as T;
}
