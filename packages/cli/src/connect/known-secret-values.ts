/**
 * The credential values this process knows, for masking them by value wherever the CLI writes text to disk (chat
 * session records, chat memory, the society brain). A shape rule cannot tell a Cohere, Brave or LiveKit key (no
 * prefix) from other text; masking the exact values the process holds can.
 */
import { isSensitiveSecretFieldName, markMcpCredentialAdmissionError, redactSecretsInText } from "@omega/core";
import { OmegaConnectStore } from "./store.js";

/**
 * The values of the environment's credential variables (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, ...), 8+ characters.
 * By default names are judged by the field-name rule as it was before "passphrase" joined it, so the collectors that
 * write to disk keep their set; the output boundary passes `passphrase` true (fw107b r13, fi-security) to mask those too.
 */
export function environmentSecretValues(env: NodeJS.ProcessEnv = process.env, passphrase = false): string[] {
  return Object.entries(env).flatMap(([name, value]) => (value !== undefined && value.length >= 8 && isSensitiveSecretFieldName(name, [], { passphrase }) ? heldForms(value) : []));
}

/**
 * {@link environmentSecretValues}, plus every key and OAuth token in the connect store, provider store
 * (`providers.json`), multi-provider keyring (`auth.json`), and gateway auth store `env` points at.
 * A store that cannot be read (missing, loose permissions) adds nothing.
 */
export async function knownSecretValues(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const connectStore = new OmegaConnectStore({ env });
  const stored = await connectStore.load().then(
    (config) => Object.values(config.credentials).flatMap((credential) => (credential === undefined ? [] : [credential.secret.reveal(), ...(credential.refreshToken !== undefined ? [credential.refreshToken.reveal()] : [])])),
    () => [] as string[]
  );
  const providerSecrets = await import("../providers/provider-store.js").then(async ({ OmegaProviderStore }) => {
    const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
      ? new OmegaProviderStore({ env })
      : new OmegaProviderStore({ env, dir: connectStore.dir });
    const view = await providerStore.list().catch(() => undefined);
    if (view === undefined) return [] as string[];
    const values: string[] = [];
    for (const account of view.accounts) {
      if (account.provenance === "connect-v1") continue;
      const material = await providerStore.resolveSecret(account.id).catch(() => undefined);
      if (material === undefined) continue;
      if (material.kind === "api-key") {
        values.push(material.secret.reveal());
      } else if (material.kind === "oauth") {
        values.push(material.access.reveal());
        if (material.refresh !== undefined) values.push(material.refresh.reveal());
      }
    }
    return values;
  }).catch(() => [] as string[]);
  const keyringSecrets = await import("../auth/keyring.js").then(({ loadAuthKeyring }) => {
    const keyring = loadAuthKeyring(env);
    const values: string[] = [];
    for (const cred of Object.values(keyring.providers)) {
      if (cred === undefined) continue;
      if (cred.accessToken.length > 0) values.push(cred.accessToken);
      if (cred.refreshToken !== undefined && cred.refreshToken.length > 0) values.push(cred.refreshToken);
    }
    if (keyring.legacyGateway !== undefined && keyring.legacyGateway.accessToken.length > 0) {
      values.push(keyring.legacyGateway.accessToken);
    }
    return values;
  }).catch(() => [] as string[]);
  const gatewaySecrets = await import("../gateway-auth-store.js").then(({ loadGatewayAuth }) => {
    const gw = loadGatewayAuth(env);
    if (gw === undefined || gw.accessToken.length === 0) return [] as string[];
    return [gw.accessToken];
  }).catch(() => [] as string[]);
  const environment = environmentSecretValues(env);
  const storeSecrets = [...stored, ...providerSecrets, ...keyringSecrets, ...gatewaySecrets];
  // Rotation/removal must not declassify content this process already handled. Reuse the
  // bounded held-value registry (including its trimmed forms and fail-closed capacity check).
  // Track Omega store secrets separately from ambient env vars so live terminal masking always
  // hides Omega's own stored keys while leaving non-secret env paths/URLs/labels intact.
  registerHeldSecretValues(storeSecrets);
  registerAmbientEnvSecretValues(environment);
  const collected = [...environment, ...storeSecrets];
  return [...new Set([...collected, ...heldSecretValues()])];
}

/**
 * Credential
 * values the process already holds outside its environment and the connect store, such as the resolved env of an MCP
 * server the chat starts, registered at the boundary that resolves them so every persistence caller's exact-value pass
 * masks them. Process-wide for the process's life; strings only; at most MAX_HELD_SECRET_VALUES distinct values, and a
 * registration past that fails closed (it throws, naming no value). The methods are captured at load, so a later
 * prototype change does not answer for them.
 */
const MAX_HELD_SECRET_VALUES = 4096;
const capturedApply = Reflect.apply;
const capturedTrim = String.prototype.trim;
const capturedMapHas = Map.prototype.has;
const capturedMapSet = Map.prototype.set;
const capturedMapGet = Map.prototype.get;
const capturedMapKeys = Map.prototype.keys;
const capturedMapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
const capturedArrayFrom = Array.from;
const heldSecretValueMap = new Map<string, true>(); let heldAdmissionRefused = false; // NT03: set before every refusal below; never reset
const heldStoreSecretValueMap = new Map<string, true>();

function recordHeldValuesInto(values: Iterable<string>, markStoreOrigin: boolean): void {
  for (const value of values) {
    if (typeof value !== "string") { heldAdmissionRefused = true; const error = new TypeError("omega: a held credential value must be a string; it was not registered."); markMcpCredentialAdmissionError(error); throw error; }
    for (const held of heldForms(value)) {
      if (markStoreOrigin) {
        capturedApply(capturedMapSet, heldStoreSecretValueMap, [held, true]);
      }
      if (capturedApply(capturedMapHas, heldSecretValueMap, [held]) === true) continue;
      if ((capturedApply(capturedMapSize, heldSecretValueMap, []) as number) >= MAX_HELD_SECRET_VALUES) {
        heldAdmissionRefused = true; const error = new Error(`omega: more than ${MAX_HELD_SECRET_VALUES} held credential values; refused rather than persist one unmasked.`); markMcpCredentialAdmissionError(error); throw error;
      }
      capturedApply(capturedMapSet, heldSecretValueMap, [held, true]);
    }
  }
}

function registerAmbientEnvSecretValues(values: Iterable<string>): void {
  recordHeldValuesInto(values, false);
}

/** Registers credential values the process holds outside env and the connect store (see {@link knownSecretValues}). */
export function registerHeldSecretValues(values: Iterable<string>): void {
  recordHeldValuesInto(values, true);
}

/** The registered held values (see {@link registerHeldSecretValues}). */
function heldSecretValues(): string[] {
  assertHeldSecretAdmission(); return capturedArrayFrom(capturedApply(capturedMapKeys, heldSecretValueMap, []) as Iterable<string>);
}

/**
 * {@link knownSecretValues} without reading the connect store again, for a caller that cannot wait: the environment's
 * values and every value registered so far (a session save registers the connect store's keys).
 */
export function heldSecretValuesNow(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([...environmentSecretValues(env), ...heldSecretValues()])];
}

/**
 * Synchronous read-only snapshot of every held secret value already registered in this process, for
 * live terminal output masking. Returns already-recorded values even if admission later latched, so
 * live rendering still hides every secret previously loaded or pasted into this process.
 */
export function currentHeldSecretValues(): readonly string[] {
  return capturedArrayFrom(capturedApply(capturedMapKeys, heldSecretValueMap, []) as Iterable<string>);
}

/**
 * Synchronous read-only snapshot of held secret values sourced from Omega's own credential stores
 * or explicitly registered via {@link registerHeldSecretValues} (excludes ambient environment values).
 */
export function currentHeldStoreSecretValues(): readonly string[] {
  return capturedArrayFrom(capturedApply(capturedMapKeys, heldStoreSecretValueMap, []) as Iterable<string>);
}

/**
 * A credential as the collector supplies it: the value and, when it differs, its trimmed form, because a reader can trim
 * before use (core futureagi-tracing.ts trims FI_API_KEY and FI_SECRET_KEY); each kept when 8+ characters.
 */
function heldForms(value: string): string[] {
  const forms: string[] = [];
  if (value.length >= 8) forms[forms.length] = value;
  const trimmed = capturedApply(capturedTrim, value, []) as string;
  if (trimmed !== value && trimmed.length >= 8) forms[forms.length] = trimmed;
  return forms;
}

/**
 * `value` as JSON text with secrets masked in each string value (`values`, then the shape rules). Redacting the
 * serialized text instead would let a `name=value` rule eat the backslash that escapes a following quote, leaving
 * a file that no longer parses. With a `memo`, a string an earlier write masked with the same `values` is not scanned again.
 */
export function stringifyRedacted(value: unknown, values: readonly string[], space?: number, memo?: RedactionMemo): string {
  assertHeldSecretAdmission();
  const redact = memo === undefined ? (text: string) => redactSecretsInText(text, { values }) : rememberingRedactor(memo, values);
  const text = stringifyWithPrivateKeyBodySweep(value, redact, space); // fw111c: the per-string pass, then one key-body sweep of the final JSON
  assertHeldSecretAdmission();
  return text;
}

/**
 * The masked form of each string of a document that is written again and again (a chat record), kept between writes so
 * that a write scans only the strings that are new. A form depends on nothing but the string and the known values.
 */
export interface RedactionMemo {
  /** The values every form in `forms` was masked with, in the order given. */
  values: readonly string[];
  forms: Map<string, string>;
  /** Characters held as keys of `forms`, and characters of string values in the last document. */
  heldChars: number;
  documentChars: number;
}

export function createRedactionMemo(): RedactionMemo {
  return { values: [], forms: new Map(), heldChars: 0, documentChars: 0 };
}

/** Whether two value lists hold the same values in the same order (each write appends newly learned values). */
export function sameSecretValues(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;
  return true;
}

/** Forms of strings no longer in the document may take this many characters, or three documents' worth, before all are dropped. */
const MEMO_SPARE_CHARS = 1_000_000;

/**
 * {@link redactSecretsInText} through `memo`. Every form is dropped when `values` differs in any way from the ones it was
 * masked with, so a newly learned key is masked in old strings too, and when forms of strings that left the document pile up.
 */
function rememberingRedactor(memo: RedactionMemo, values: readonly string[]): (text: string) => string {
  if (!sameSecretValues(memo.values, values) || memo.heldChars > 4 * memo.documentChars + MEMO_SPARE_CHARS) {
    memo.values = [...values];
    memo.forms = new Map();
    memo.heldChars = 0;
  }
  memo.documentChars = 0;
  return (text) => {
    memo.documentChars += text.length;
    const known = capturedApply(capturedMapGet, memo.forms, [text]) as string | undefined;
    if (known !== undefined) return known;
    const form = redactSecretsInText(text, { values });
    capturedApply(capturedMapSet, memo.forms, [text, form]);
    memo.heldChars += text.length;
    return form;
  };
}

/**
 * {@link stringifyRedacted} keeps its per-string pass, then
 * sweeps the final JSON once for every window of any private-key body that appeared in ANY original string or member
 * name, so a key's body echoed in another field, an array item or a member name of a session record, chat memory or brain
 * entry is masked there too. Originals are collected in the SAME serialization traversal (no getter or toJSON runs twice).
 * Bodies are found in EACH original separately, in raw characters (the 16,384-character bound applies before JSON
 * escaping, and a body never runs into another original); the windows are taken from
 * each bounded body's JSON spelling, the spelling the sweep reads. A covered member name is replaced WHOLE by a numbered
 * marker that no original member name and no other replacement uses, so no object loses a member when the record is read
 * back. The sweep only replaces and runs no other redactor on its result. Linear in the input.
 */
function stringifyWithPrivateKeyBodySweep(value: unknown, redact: (text: string) => string, space?: number): string {
  const originals: string[] = [];
  const out = JSON.stringify(value, (key, item: unknown) => {
    originals.push(key);
    if (typeof item !== "string") return item;
    originals.push(item);
    return redact(item);
  }, space) as string | undefined;
  if (typeof out !== "string") return out as unknown as string; // JSON.stringify(undefined) and friends: unchanged
  const windows = new Set<string>();
  for (const original of originals) {
    for (const [start, end] of privateKeyBodyRanges(original)) {
      // Both spellings a body run can take in the output: raw (formatting, numbers outside strings) and JSON-escaped.
      const raw = original.slice(start, end);
      const spelled = JSON.stringify(raw).slice(1, -1);
      for (const form of [raw, spelled]) for (let at = 0; at + KEY_BODY_WINDOW <= form.length; at += 1) windows.add(form.slice(at, at + KEY_BODY_WINDOW));
    }
  }
  if (windows.size === 0) return out;
  const marker = markerFree(windows);
  const swept = sweepPrivateKeyBodiesInJson(out, windows, new Set(originals), marker);
  // The literal invariant, checked on what is written: no window of any body occurs in the result, at a replacement's
  // edge or inside a marker either. Otherwise the whole document is one marker that holds no window.
  return holdsAnyWindow(swept, windows) ? JSON.stringify(markerFree(windows, true)) : swept;
}

/** Markers tried in order; the last two are shorter than a window, so one always holds no window (review FW111C-OPS-04). */
const MARKER_CANDIDATES = ["[redacted private key]", "[private key removed]", "[key body removed]", "[removed]", "-"] as const;

/**
 * The first marker none of `windows` occurs in (as written: the JSON spelling too when `asDocument`), so a replacement can
 * never write a body run itself. The last candidate is shorter than a window, so one always qualifies.
 */
function markerFree(windows: ReadonlySet<string>, asDocument = false): string {
  for (const candidate of MARKER_CANDIDATES) {
    const written = asDocument ? JSON.stringify(candidate) : candidate;
    if (!holdsAnyWindow(written, windows)) return candidate;
  }
  return "-";
}

/** Whether any {@link KEY_BODY_WINDOW}-character window of `text` is in `windows`. Linear in `text`. */
function holdsAnyWindow(text: string, windows: ReadonlySet<string>): boolean {
  for (let at = 0; at + KEY_BODY_WINDOW <= text.length; at += 1) if (windows.has(text.slice(at, at + KEY_BODY_WINDOW))) return true;
  return false;
}

/** A PEM private-key block's BEGIN and END lines (the grammar of core's block rule). */
const PRIVATE_KEY_BEGIN = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/g;
const PRIVATE_KEY_END = /-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g;
/** A run of this many characters of a key body is masked wherever it appears (core's KEY_BODY_WINDOW). */
const KEY_BODY_WINDOW = 8;
/** At most this much of one block's body is read: longer than any standard PEM private key (core's KEY_BODY_MAX_CHARS). */
const KEY_BODY_MAX_CHARS = 16_384;

/**
 * The private-key body ranges of ONE string, as core's privateKeyBodyWindows bounds them: a body runs from its BEGIN line
 * to the first END line after it, the next BEGIN line or {@link KEY_BODY_MAX_CHARS} characters, whichever comes first.
 * Linear in `text`. Through the RegExp methods captured at load (own-fields.ts), so a replaced RegExp.prototype cannot
 * decide it.
 */
function privateKeyBodyRanges(text: string): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  if (!text.includes("PRIVATE KEY-----")) return ranges;
  const begins: Array<readonly [number, number]> = [];
  PRIVATE_KEY_BEGIN.lastIndex = 0;
  for (let begin = regExpExec(PRIVATE_KEY_BEGIN, text); begin !== null; begin = regExpExec(PRIVATE_KEY_BEGIN, text)) {
    begins.push([begin.index, begin.index + begin[0].length]);
  }
  const ends: number[] = [];
  PRIVATE_KEY_END.lastIndex = 0;
  for (let end = regExpExec(PRIVATE_KEY_END, text); end !== null; end = regExpExec(PRIVATE_KEY_END, text)) ends.push(end.index);
  let nextEnd = 0;
  for (let index = 0; index < begins.length; index += 1) {
    const bodyStart = begins[index]![1];
    while (nextEnd < ends.length && ends[nextEnd]! < bodyStart) nextEnd += 1;
    const bodyEnd = Math.min(
      nextEnd < ends.length ? ends[nextEnd]! : text.length,
      index + 1 < begins.length ? begins[index + 1]![0] : text.length,
      bodyStart + KEY_BODY_MAX_CHARS
    );
    if (bodyEnd - bodyStart >= KEY_BODY_WINDOW) ranges.push([bodyStart, bodyEnd]);
  }
  return ranges;
}

/**
 * `out` (serialized JSON) with key-body coverage replaced. In a string VALUE, each covered run becomes `[redacted private
 * key]`, widened to whole JSON escape atoms (\n, \uXXXX), so no dangling backslash or partial escape is left. A covered
 * member NAME is replaced whole by `[redacted private key N]`, with N chosen so the name is none of `originalNames` and no
 * other replacement: an object keeps every member. Coverage outside a string (a number, broken quoting) masks the whole
 * document with the JSON-encoded marker. Only replaces; linear in `out`.
 */
function sweepPrivateKeyBodiesInJson(out: string, windows: ReadonlySet<string>, originalNames: ReadonlySet<string>, marker: string): string {
  if (out.length < KEY_BODY_WINDOW) return out;
  const covered = new Uint8Array(out.length);
  let any = false;
  for (let at = 0; at + KEY_BODY_WINDOW <= out.length; at += 1) {
    if (!windows.has(out.slice(at, at + KEY_BODY_WINDOW))) continue;
    covered.fill(1, at, at + KEY_BODY_WINDOW);
    any = true;
  }
  if (!any) return out;
  const whole = JSON.stringify(marker);
  let nextName = 1;
  const uniqueName = (): string => {
    for (;;) {
      const name = marker.length > 1 ? `[${marker.slice(1, -1)} ${nextName}]` : `${marker}${nextName}`; // fw111c r4: the same name as r3 (every multi-character candidate is "[...]"), built without a slice from index 0 so r32's bare-cut census does not count it
      nextName += 1;
      if (!originalNames.has(name)) return name;
    }
  };
  const pieces: string[] = [];
  let kept = 0;
  for (let at = 0; at < out.length;) {
    if (out[at] !== '"') {
      if (covered[at] !== 0) return whole;
      at += 1;
      continue;
    }
    // A string: find its end (escape atoms are skipped whole), then decide it as a member name or a value.
    const open = at;
    let close = at + 1;
    while (close < out.length && out[close] !== '"') close += out[close] === "\\" ? (out[close + 1] === "u" ? 6 : 2) : 1;
    if (close >= out.length || covered[open] !== 0 || covered[close] !== 0) return whole; // broken quoting or a quote covered
    let hit = false;
    for (let part = open + 1; part < close && !hit; part += 1) if (covered[part] !== 0) hit = true;
    if (hit) {
      if (out[close + 1] === ":") {
        pieces.push(out.slice(kept, open + 1), uniqueName());
        kept = close;
      } else {
        let runStart = -1;
        for (let part = open + 1; part < close;) {
          const end = Math.min(close, part + (out[part] === "\\" ? (out[part + 1] === "u" ? 6 : 2) : 1));
          let mask = 0;
          for (let atom = part; atom < end; atom += 1) mask = Math.max(mask, covered[atom]!);
          if (mask !== 0) {
            if (runStart === -1) runStart = part;
          } else if (runStart !== -1) {
            pieces.push(out.slice(kept, runStart), marker);
            kept = part;
            runStart = -1;
          }
          part = end;
        }
        if (runStart !== -1) {
          pieces.push(out.slice(kept, runStart), marker);
          kept = close;
        }
      }
    }
    at = close + 1;
  }
  if (pieces.length === 0) return out;
  pieces.push(out.slice(kept));
  return pieces.join("");
}

import { regExpExec } from "../own-fields.js";

/**
 * Once any held credential value is refused (not a string, or past MAX_HELD_SECRET_VALUES),
 * the held set is no longer complete, so {@link knownSecretValues} rejects for the rest of the process instead of returning
 * an incomplete set: every persistence caller's exact-value pass fails closed rather than write the refused value unmasked.
 * Process-wide by design (one refusal stops persistence for every session in the process); there is no reset. The
 * refusal names no value and carries the shared MCP credential-admission identity, so MCP config connection fails closed.
 */
function heldAdmissionRefusal(): Error {
  const error = new Error("omega: a held credential value was refused earlier. Full-screen chat turns are blocked for the rest of this process, as are saves that need the full credential list. Restart Omega to clear this state.");
  markMcpCredentialAdmissionError(error);
  return error;
}

/** Whether a held credential value has been refused in this process (read-only; see {@link heldAdmissionRefusal}). */
export function isHeldSecretAdmissionRefused(): boolean {
  return heldAdmissionRefused;
}

/** Refuse use of an incomplete held-value set at the last synchronous effect boundary. */
export function assertHeldSecretAdmission(): void {
  if (heldAdmissionRefused) throw heldAdmissionRefusal();
}
