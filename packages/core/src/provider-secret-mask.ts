/**
 * @module provider-secret-mask
 *
 * Keys this process holds never travel to a model provider or an Omega server inside text the process built.
 *
 *
 * A tool error that quotes a key, a tool result that read a file with one in it, or a system message a bug filled
 * with one would otherwise be sent to a third party, kept in its logs, and put in the model's context, where the
 * agent could reuse it through any tool. Every value the process knows as a credential (credential-named
 * environment values of 8+ characters, passphrase-named ones included, and every value of 16+ characters a registered
 * source returns, such as the CLI's connect store) is replaced by `[redacted]` in every spelling text can carry
 * ({@link secretValueSpellingsOf}: raw, JSON-escaped up to three times, percent-encoded in any hex case).
 *
 * What is masked: tool messages (results and errors: text, event names and payload leaves, and rendered media
 * descriptors) and system and developer messages, which are platform-built and should never hold a key (a match there
 * is counted: {@link providerSystemSecretMatches}). Genuine user and assistant text is not changed: a key a user
 * pastes is theirs to share. No shape rule runs here; this is exact values only.
 */
import { isSensitiveSecretFieldName, REDACTED_PLACEHOLDER } from "./secret-redaction.js"; import { ownField } from "./own-fields.js";
import type { ContentPart, JsonValue, Message, ModelRequest } from "./types.js";
import { copyTruncationDescriptor } from "./model-request-truncation.js";

/** Lazy credential source: arrays assert completeness; a structured result must explicitly report a complete read. */
export type KnownSecretValuesSource = () => readonly string[] | { readonly values: readonly string[]; readonly complete: boolean };

const sources = new Set<KnownSecretValuesSource>();
let systemMatches = 0;
let refusedSourceValues = 0;

/**
 * Adds a source of credential values (the CLI registers its connect-store reader). It is called each time a request
 * is masked; a throwing or incomplete source withholds protected content. Returns a function that removes it.
 * Values below {@link KNOWN_SECRET_MIN_LENGTH} are dropped on collection and counted by {@link knownSecretValueRefusals}.
 */
export function registerKnownSecretValuesSource(source: KnownSecretValuesSource): () => void {
  sources.add(source);
  return () => { sources.delete(source); };
}

/** Removes every registered source and zeroes the system-message and refusal counters (for tests). */
export function resetKnownSecretValuesSourcesForTests(): void {
  sources.clear();
  systemMatches = 0;
  refusedSourceValues = 0;
}

/** How many system or developer messages held a known credential value and were masked. Value-free: a count only. */
export function providerSystemSecretMatches(): number {
  return systemMatches;
}

/** Count of short registered-source values dropped across collections, including repeats. Contains no payload. */
export function knownSecretValueRefusals(): number {
  return refusedSourceValues;
}

/** fi-security R-VAL: the masking minimum for a credential-named environment value or a granted MCP credential; any other known value counts from 16. */
export const KNOWN_SECRET_ENV_MIN_LENGTH = 8;
/** Minimum raw string length (UTF-16 code units) for registered values; environment admission is separate. */
export const KNOWN_SECRET_MIN_LENGTH = 16;

/**
 * The credential values known now: every credential-named environment value of 8+ characters (passphrase-named
 * variables included), and registered values of 16+ characters. Throws a fixed, value-free error if any source is incomplete.
 */
export function knownSecretValuesNow(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const collected = collectKnownSecretValues(env);
  // This values-only API cannot represent an incomplete set: never return a silently partial array.
  // Masking entry points consume the same snapshot, including completeness, and withhold whole content.
  if (!collected.complete) {
    throw new Error("Credential values are incomplete.");
  }
  // The error above deliberately carries neither source exceptions nor any collected values.
  // Legacy array sources still mean a complete set; structured sources explicitly report completeness.
  // Collection remains lazy, per request, and preserves both admission floors.
  return collected.values;
}

/** Admission provenance is retained, not reconstructed from a later environment or source read. */
export interface KnownSecretValueAdmission {
  readonly value: string;
  readonly provenance: "environment" | "registered-source";
}

/** Read the same lazy collection, including incompleteness, without re-admitting retained values. */
export function knownSecretValueAdmissionsNow(env: Readonly<Record<string, string | undefined>> = process.env): {
  readonly admitted: readonly KnownSecretValueAdmission[];
  readonly complete: boolean;
} {
  const admitted: KnownSecretValueAdmission[] = [];
  const { complete } = collectKnownSecretValues(env, admitted);
  return { admitted, complete };
}

/**
 * Every spelling of one value that text can carry: raw; JSON-escaped once, twice and three times (JSON carried as a
 * string inside JSON, as a tool result that embeds a tool's JSON output is), each level in JavaScript's spelling or in
 * Python's json spelling (`json.dumps` with its default `ensure_ascii`: every character outside printable ASCII as a
 * lower-case `\uXXXX` escape); and, for a value with no lone surrogate, percent-encoded (upper-case hex) and in the
 * URLSearchParams (application/x-www-form-urlencoded) spelling, with `+` for a space.
 * {@link maskKnownSecretSpellings} also matches the escapes of the two percent spellings in lower or mixed case.
 */
export function secretValueSpellingsOf(value: string): string[] {
  const spellings = new Set<string>([value]);
  // Each level escapes the one before in JavaScript's or in Python's spelling (JSON a Python tool wrote, carried in JSON).
  let level: string[] = [value];
  for (let depth = 0; depth < 3; depth += 1) {
    level = [...new Set(level.flatMap((item) => [maskSlice(JSON.stringify(item), 1, -1), pythonJsonSpelling(item)]))];
    for (const item of level) spellings.add(item);
  }
  let percent: string[] = [];
  // URLSearchParams would replace a lone surrogate, spelling another value: no percent spelling, no form spelling.
  try { percent = [...new Set([encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2)])]; } catch { /* a lone surrogate has no percent spelling */ }
  for (const spelling of percent) {
    spellings.add(spelling);
    spellings.add(foldEscapes(spelling));
  }
  return rememberPercentSpellings([...spellings], percent);
}

/**
 * Python's `json.dumps(value)` without its quotes, default options (`ensure_ascii`): `"` and `\` escaped, `\b`, `\f`,
 * `\n`, `\r` and `\t` by name, and every other character outside printable ASCII (U+0020 to U+007E) as `\u` and four
 * lower-case hex digits, a character above U+FFFF as its two surrogate escapes.
 */
function pythonJsonSpelling(value: string): string {
  const named: Readonly<Record<string, string>> = { '"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    const code = value.charCodeAt(index);
    out += Object.hasOwn(named, char) ? named[char]! : code >= 0x20 && code <= 0x7e ? char : `\\u${code.toString(16).padStart(4, "0")}`;
  }
  return out;
}

/**
 * {@link secretValueSpellingsOf} plus one extra percent-encoded form of the value (for example its
 * application/x-www-form-urlencoded spelling), matched like the built-in percent spelling: hex escapes in any case.
 */
export function secretValueSpellingsWithPercentForm(value: string, percentForm: string): string[] {
  const base = secretValueSpellingsOf(value);
  const spellings = [...new Set([...base, percentForm, foldEscapes(percentForm)])];
  return rememberPercentSpellings(spellings, [...(percentSpellings.get(base) ?? []), percentForm]);
}

/** Every value's spellings ({@link secretValueSpellingsOf}), 8+ characters, longest first, so no shorter one cuts a longer one. */
export function secretValueSpellings(values: readonly string[]): string[] {
  const variants = values.map(secretValueSpellingsOf);
  const spellings = [...new Set(variants.flat())].filter((spelling) => spelling.length >= 8).sort((a, b) => b.length - a.length);
  const percent = variants.flatMap((items) => percentSpellings.get(items) ?? []).filter((spelling) => spelling.length >= 8);
  rememberPercentSpellings(spellings, percent);
  const key = JSON.stringify([spellings, [...new Set(percent)].sort()]);
  spellingCacheKeys.set(spellings, key);
  return spellings;
}

/**
 * `text` with every spelling replaced by `[redacted]`. A percent-encoded spelling also matches with its escapes'
 * hex digits in any case (`%2B`, `%2b`, mixed); every other character matches exactly.
 */
export function maskKnownSecretSpellings(text: string, spellings: readonly string[]): string {
  // Match once, reject placeholder overlaps, then validate the rendered and JSON-serialized result.
  // The spelling array carries URI provenance and owns the compiled matcher shared by all leaves.
  return maskWithCompiledSpellings(text, spellings);
}

/**
 * A JSON value with string leaves masked and matching serialized scalar leaves replaced by the string marker.
 * Object keys stay schema, never renamed or merged; final serialization is checked outside key-only spans.
 */
export function maskKnownSecretSpellingsInJson(value: JsonValue, spellings: readonly string[]): JsonValue {
  const masked = maskJsonLeaves(value, spellings);
  // One check of the entire serialization also catches spellings spanning scalar/separator boundaries.
  // The existing schema-key exclusion remains explicit; no matching value or cross-field match is exempt.
  validateMaskedJson(masked, spellings);
  return masked;
  // Leaf recursion and serialization validation live below to retain existing citation line positions.
  // Numeric/boolean/null matches become string markers, never malformed JSON fragments.
  // A marker collision or residual rendered spelling refuses with a fixed, value-free error.
}

/**
 * `text` masked against the credential values known now: for text a package builds and sends on its own wire (a
 * computer-use tool error, for example). Incomplete sources withhold the whole string; unsafe marker collisions refuse.
 */
export function maskKnownCredentialValues(text: string): string {
  const { values, complete } = collectKnownSecretValues();
  if (!complete) return withheldContent(cachedSpellingsForValues(values).spellings);
  return values.length === 0 ? text : maskKnownSecretSpellingsUnion(text, cachedSpellingsForValues(values).spellings);
}

/**
 * {@link maskKnownSecretSpellings}, except that a match starting inside another and ending past it extends that span:
 * values that overlap in `text` are masked as the union of their spans, with one marker and no leftover piece of
 * either. Matches that only touch keep a marker each. For a caller whose text a server writes (a stdio MCP server's
 * JSON-RPC error); the shared masker keeps its leftmost-longest selection.
 * @internal
 */
export function maskKnownSecretSpellingsUnion(text: string, spellings: readonly string[]): string {
  return maskWithCompiledSpellings(text, spellings, true);
}

/** Reversed Aho-Corasick finds the longest match per start without enumerating overlapping outputs. */
function maskWithCompiledSpellings(text: string, spellings: readonly string[], union = false): string {
  const compiled = compiledSpellings(spellings);
  const { exact, percent } = compiled;
  if (exact.next.size === 0 && percent.next.size === 0) return text;
  const may = textMayMatchCompiled(text, compiled);
  if (!may.exact && !may.percent) return checkedMaskedText(text, spellings, true);
  const longest = new Uint32Array(text.length);
  if (may.exact) collectSpellingStarts(exact, text, longest);
  if (may.percent) collectPercentSpellingStarts(percent, text, longest);
  let out = "";
  let from = 0;
  let at = 0;
  while (at < text.length) {
    const length = longest[at]!;
    if (length === 0) {
      at += 1;
      continue;
    }
    // One candidate per UTF-16 start bounds memory even when every pattern matches every prefix.
    // Select leftmost-longest matches only after both exact and URI candidates have been merged.
    let end = at + length;
    // The union variant extends the span over every match that starts inside it and ends past it.
    for (let inner = at + 1; union && inner < end; inner += 1) {
      if (longest[inner] !== 0 && inner + longest[inner]! > end) end = inner + longest[inner]!;
    }
    out += maskSlice(text, from, at) + REDACTED_PLACEHOLDER;
    at = end;
    from = at;
  }
  return checkedMaskedText(from === 0 ? text : out + maskSlice(text, from), spellings, from === 0);
}

/** `text` with the two hex digits of every `%XX` escape lower-cased; the length and every other character unchanged. */
function foldEscapes(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    const high = text[index + 1];
    const low = text[index + 2];
    if (char === "%" && isHexDigit(high) && isHexDigit(low)) {
      out += `%${maskLower(high!)}${maskLower(low!)}`;
      index += 2;
    } else {
      out += char;
    }
  }
  return out;
}

function isHexDigit(char: string | undefined): boolean {
  return char !== undefined && ((char >= "0" && char <= "9") || (char >= "a" && char <= "f") || (char >= "A" && char <= "F"));
}

function maskPart(part: ContentPart, spellings: readonly string[]): ContentPart { part = maskPartDescriptors(part, spellings);
  if (part.type === "text") {
    const text = maskKnownSecretSpellings(part.text, spellings);
    return text === part.text ? part : { ...part, text };
  }
  if (part.type === "event") {
    const payload = maskKnownSecretSpellingsInJson(part.payload, spellings);
    return JSON.stringify(payload) === JSON.stringify(part.payload) ? part : { ...part, payload: payload as typeof part.payload };
  }
  if (part.type === "search_result") {
    // Anthropic sends the block as is (source and title via maskPartDescriptors); every text block is masked too.
    const content = part.content.map((block) => {
      const text = maskKnownSecretSpellings(block.text, spellings);
      return text === block.text ? block : { ...block, text };
    });
    return content.every((block, index) => block === part.content[index]) ? part : { ...part, content };
  }
  return part;
}

function maskMessage(message: Message, spellings: readonly string[]): Message {
  if (typeof message.content === "string") {
    const content = maskKnownSecretSpellings(message.content, spellings);
    return content === message.content ? message : { ...message, content };
  }
  const parts = message.content.map((part) => maskProtectedProviderPart(part, spellings, true));
  return parts.every((part, index) => part === (message.content as ContentPart[])[index]) ? message : { ...message, content: parts };
}

/**
 * `request` with tool, system and developer messages masked against the credential values known now. The same
 * object comes back when complete sources find no match; an incomplete source withholds whole protected content.
 */
function maskRequestFromCollection(request: ModelRequest, collection: ReturnType<typeof collectKnownSecretValues>, spellings: readonly string[] = cachedSpellingsForValues(collection.values).spellings): ModelRequest {
  const { values, complete } = collection;
  if (!complete) return withholdProtectedMessages(request, spellings); if (values.length === 0) return request;
  // Dispatch callers reuse the snapshot's array, preserving percent provenance and its compiled matcher.
  let changed = false;
  const messages = request.messages.map((message) => {
    if (!hasProtectedProviderContent(message)) return message;
    const masked = maskProtectedProviderMessage(message, spellings, true);
    if (masked !== message) {
      changed = true;
      if (message.role === "system" || message.role === "developer") systemMatches += 1;
    }
    return masked;
  });
  return changed ? copyRequestWithMessages(request, messages) : request;
}

interface SpellingTrie extends SpellingAutomatonLinks {
  readonly next: Map<string, SpellingTrie>;
  terminal: boolean;
}
interface CompiledSpellings {
  readonly exact: SpellingTrie;
  readonly percent: SpellingTrie;
  readonly exactPatterns: readonly string[];
  readonly prefilterExact: boolean;
  readonly hasPercent: boolean;
}

// A literal percent sign is not proof of URI encoding. Keep that provenance on the generated array,
// not on each string, since the same spelling can be literal in one operation and encoded in another.
const percentSpellings = new WeakMap<readonly string[], readonly string[]>();
const spellingMatchers = new WeakMap<readonly string[], CompiledSpellings>();

function rememberPercentSpellings(spellings: string[], percent: readonly string[]): string[] {
  percentSpellings.set(spellings, percent);
  return spellings;
}
/** @internal */
export function compiledSpellings(spellings: readonly string[]): CompiledSpellings {
  const cached = spellingMatchers.get(spellings);
  if (cached !== undefined) return cached;
  const key = spellingCacheKeys.get(spellings);
  if (key !== undefined) {
    const byKey = compiledSpellingsByKey.get(key);
    if (byKey !== undefined) {
      spellingMatchers.set(spellings, byKey);
      return byKey;
    }
  }
  assertPlaceholderSafe(spellings); const exact = spellingTrie(spellings);
  const percent = spellingTrie((percentSpellings.get(spellings) ?? []).filter((spelling) => maskIncludes(spelling, "%")).map(foldEscapes), true);
  const exactPatterns = spellings.filter((spelling) => spelling.length > 0);
  const prefilterExact = exactPatterns.length <= EXACT_PREFILTER_MAX_PATTERNS && exactPatterns.every((spelling) => spelling.length <= EXACT_PREFILTER_MAX_LENGTH);
  const compiled: CompiledSpellings = { exact, percent, exactPatterns, prefilterExact, hasPercent: percent.next.size > 0 };
  spellingMatchers.set(spellings, compiled);
  if (key !== undefined) {
    if (compiledSpellingsByKey.size >= MAX_SPELLINGS_CACHE_ENTRIES) {
      const oldest = compiledSpellingsByKey.keys().next().value;
      if (oldest !== undefined) compiledSpellingsByKey.delete(oldest);
    }
    compiledSpellingsByKey.set(key, compiled);
  }
  return compiled;
}

function spellingTrie(patterns: readonly string[], percent = false): SpellingTrie {
  const root: SpellingTrie = { next: new Map(), terminal: false, width: 0, failure: undefined, output: undefined, hex: undefined };
  for (const pattern of patterns) {
    if (pattern.length === 0) continue;
    let node = root;
    // Reversing makes the nearest terminal output the longest original match at this start.
    for (const char of reversedSpellingUnits(pattern, percent)) {
      // URI escapes are one symbol; raw and JSON text remain exact UTF-16 units.
      let child = node.next.get(char);
      if (child === undefined) {
        child = { next: new Map(), terminal: false, width: node.width + char.length, failure: undefined, output: undefined, hex: undefined };
        node.next.set(char, child);
      }
      node = child;
    }
    node.terminal = true;
  }
  return linkSpellingFailures(root);
}
/** @internal */
export function collectSpellingStarts(root: SpellingTrie, text: string, longest: Uint32Array): void {
  let node = root;
  if (root.next.size === 0) return;
  for (let index = text.length - 1; index >= 0; index -= 1) {
    node = advanceSpelling(root, node, text[index]!);
    const length = spellingOutputLength(node);
    if (length > longest[index]!) {
      longest[index] = length;
    }
  }
}

function maskPartDescriptors(part: ContentPart, spellings: readonly string[]): ContentPart {
  let masked: Record<string, unknown> | undefined;
  // These fields become provider text, even when projection happens after masking (or bridges to a
  // user-role media message): a document's context and a search_result's source and title included.
  // Bytes, discriminants, protocol ids and non-rendered metadata stay alone.
  for (const [field, value] of Object.entries(part)) {
    if (field !== "name" && field !== "mimeType" && field !== "filename" && field !== "label" && field !== "url"
      && field !== "context" && field !== "source" && field !== "title") continue;
    if (typeof value !== "string") continue;
    const text = maskKnownSecretSpellings(value, spellings);
    if (text === value) continue;
    masked ??= { ...part };
    masked[field] = text;
  }
  return masked === undefined ? part : masked as unknown as ContentPart;
}

interface SpellingAutomatonLinks {
  readonly width: number;
  failure?: SpellingTrie | undefined;
  output?: SpellingTrie | undefined;
  hex?: Map<string, SpellingTrie> | undefined;
}

function* reversedSpellingUnits(pattern: string, percent: boolean): Generator<string> {
  for (let index = pattern.length - 1; index >= 0; index -= 1) {
    if (percent && pattern[index - 2] === "%") {
      yield maskSlice(pattern, index - 2, index + 1);
      index -= 2;
    } else {
      yield pattern[index]!;
    }
  }
}

function linkSpellingFailures(root: SpellingTrie): SpellingTrie {
  root.failure = root;
  const queue = [...root.next.values()];
  for (const node of queue) node.failure = root;
  for (let index = 0; index < queue.length; index += 1) {
    const node = queue[index]!;
    for (const [char, child] of node.next) {
      const failure = advanceSpelling(root, ownField(node, "failure")!, char);
      child.failure = failure;
      child.output = failure.terminal ? failure : ownField(failure, "output");
      queue.push(child);
    }
  }
  return root;
}

function advanceSpelling(root: SpellingTrie, node: SpellingTrie, char: string): SpellingTrie {
  let next = node.next.get(char);
  while (next === undefined && node !== root) {
    node = ownField(node, "failure")!;
    next = node.next.get(char);
  }
  return next ?? root;
}

function spellingOutputLength(node: SpellingTrie): number {
  // Output links point to the nearest terminal suffix, so shorter outputs cannot improve this start.
  return node.terminal ? node.width : ownField(node, "output")?.width ?? 0;
}
/** @internal */
export function collectPercentSpellingStarts(root: SpellingTrie, text: string, longest: Uint32Array): void {
  if (root.next.size === 0) return;
  let node = root;
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (text[index - 2] === "%" && isHexDigit(text[index - 1]) && isHexDigit(text[index])) {
      // A match can start inside an unrelated escape. Those leading hex characters are literal,
      // not part of the pattern's own %XX, and must keep their case. Do not change the main state.
      const low = advanceHexSpelling(root, node, text[index]!);
      const high = advanceHexSpelling(root, low, text[index - 1]!);
      longest[index] = Math.max(longest[index]!, spellingOutputLength(low));
      longest[index - 1] = Math.max(longest[index - 1]!, spellingOutputLength(high));
      node = advanceSpelling(root, node, maskLower(maskSlice(text, index - 2, index + 1)));
      index -= 2;
    } else {
      node = advanceSpelling(root, node, text[index]!);
    }
    longest[index] = Math.max(longest[index]!, spellingOutputLength(node));
  }
}

function advanceHexSpelling(root: SpellingTrie, node: SpellingTrie, char: string): SpellingTrie {
  // The two speculative starts above cannot use the main scan's amortized failure-walk bound.
  // Cache their transitions along the failure path: at most 22 hex characters per trie node,
  // independent of text length or the number of overlapping matches. Cache no other alphabet.
  const pending: SpellingTrie[] = [];
  let target: SpellingTrie;
  while (true) {
    const cached = ownField(node, "hex")?.get(char);
    if (cached !== undefined) {
      target = cached;
      break;
    }
    const next = node.next.get(char);
    if (next !== undefined) {
      target = next;
      break;
    }
    pending.push(node);
    if (node === root) {
      target = root;
      break;
    }
    node = ownField(node, "failure")!;
  }
  for (const missed of pending) {
    const hex = ownField(missed, "hex") ?? new Map<string, SpellingTrie>(); missed.hex = hex;
    hex.set(char, target);
  }
  return target;
}


// Hardening helpers are appended so existing citation positions remain stable.
const maskingApply = Reflect.apply;
const maskingSlice = String.prototype.slice;
const maskingIncludes = String.prototype.includes;
const maskingStartsWith = String.prototype.startsWith;
const maskingEndsWith = String.prototype.endsWith;
const maskingLower = String.prototype.toLowerCase;
function maskSlice(text: string, start: number, end?: number): string { return maskingApply(maskingSlice, text, [start, end]) as string; }
function maskIncludes(text: string, part: string): boolean { return maskingApply(maskingIncludes, text, [part]) as boolean; }
function maskLower(text: string): string { return maskingApply(maskingLower, text, []) as string; }
/** An incomplete source cannot silently turn into an empty or partial complete credential set.
 * @internal */
export function collectKnownSecretValues(env: Readonly<Record<string, string | undefined>> = process.env, admitted?: KnownSecretValueAdmission[]): { values: string[]; complete: boolean } {
  const values = new Set<string>();
  let complete = true;
  try {
    for (const [name, value] of Object.entries(env)) {
      if (typeof value === "string" && value.length >= KNOWN_SECRET_ENV_MIN_LENGTH && isSensitiveSecretFieldName(name, [], { passphrase: true })) {
        values.add(value);
        admitted?.push({ value, provenance: "environment" });
      }
    }
  } catch { complete = false; }
  if (!collectSourceSecretValues(values, admitted)) complete = false;
  return { values: [...values], complete };
}

/** Adds every registered source's values to `values`; false when a source throws or reports an incomplete read. */
function collectSourceSecretValues(values: Set<string>, admitted?: KnownSecretValueAdmission[]): boolean {
  let complete = true;
  for (const source of sources) {
    try {
      const result = source();
      const found: unknown = Array.isArray(result) ? result : ownField(result, "values");
      if (!Array.isArray(result) && ownField(result, "complete") !== true) complete = false;
      if (!Array.isArray(found)) { complete = false; continue; }
      for (const value of found) {
        if (typeof value !== "string") { complete = false; continue; }
        if (value.length >= KNOWN_SECRET_MIN_LENGTH) {
          values.add(value);
          admitted?.push({ value, provenance: "registered-source" });
        } else {
          refusedSourceValues += 1;
        }
      }
    } catch { complete = false; } // Do not inspect, attach or echo the source's exception.
  }
  return complete;
}

/** Like the CLI unreadable-store fallback, withhold rather than let unknown material pass; here take the whole content. */
function withheldContent(spellings: readonly string[]): string {
  return checkedMaskedText(REDACTED_PLACEHOLDER, spellings);
}

function withholdProtectedMessages(request: ModelRequest, spellings: readonly string[]): ModelRequest {
  let changed = false;
  const messages = request.messages.map((message): Message => {
    if (!hasProtectedProviderContent(message)) return message;
    const masked = maskProtectedProviderMessage(message, spellings, false);
    if (masked !== message) changed = true;
    return masked;
  });
  // This is a completeness failure, not evidence of a known match: do not inflate systemMatches.
  return changed ? copyRequestWithMessages(request, messages) : request;
}

/** r32 output-mask-stream.ts overlapsPlaceholder, including both containment directions and partial joins. */
function assertPlaceholderSafe(spellings: readonly string[]): void {
  for (const spelling of spellings) {
    if (spelling === "") continue;
    if (maskIncludes(spelling, REDACTED_PLACEHOLDER) || maskIncludes(REDACTED_PLACEHOLDER, spelling)) refuseProtectedContent();
    for (let length = 1; length < REDACTED_PLACEHOLDER.length; length += 1) {
      if (maskingApply(maskingEndsWith, spelling, [maskSlice(REDACTED_PLACEHOLDER, 0, length)])
        || maskingApply(maskingStartsWith, spelling, [maskSlice(REDACTED_PLACEHOLDER, REDACTED_PLACEHOLDER.length - length)])) refuseProtectedContent();
    }
  }
}

function refuseProtectedContent(): never {
  const error = new Error("Credential masking withheld protected content."); providerMaskRefusals.add(error); throw error;
}

function spellingStarts(text: string, spellings: readonly string[]): Uint32Array {
  const compiled = compiledSpellings(spellings);
  const longest = new Uint32Array(text.length);
  const may = textMayMatchCompiled(text, compiled);
  if (may.exact) collectSpellingStarts(compiled.exact, text, longest);
  if (may.percent) collectPercentSpellingStarts(compiled.percent, text, longest);
  return longest;
}

function containsSpelling(text: string, spellings: readonly string[]): boolean {
  const compiled = compiledSpellings(spellings);
  const may = textMayMatchCompiled(text, compiled);
  if (!may.exact && !may.percent) return false;
  if (may.exact && compiled.prefilterExact) return true;
  const longest = new Uint32Array(text.length);
  if (may.exact) collectSpellingStarts(compiled.exact, text, longest);
  if (may.percent) collectPercentSpellingStarts(compiled.percent, text, longest);
  return longest.some((length) => length !== 0);
}

/** Replacing again is not a repair: a surviving or synthesized credential refuses before anything is returned. */
function checkedMaskedText(text: string, spellings: readonly string[], rawAlreadyClean = false): string {
  if ((!rawAlreadyClean && containsSpelling(text, spellings)) || containsSpelling(JSON.stringify(text), spellings)) refuseProtectedContent();
  return text;
}

function maskJsonLeaves(value: JsonValue, spellings: readonly string[]): JsonValue {
  if (typeof value === "string") return maskKnownSecretSpellings(value, spellings);
  if (Array.isArray(value)) return value.map((item) => maskJsonLeaves(item, spellings));
  if (value !== null && typeof value === "object") {
    const out: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    for (const [key, item] of Object.entries(value)) out[key] = maskJsonLeaves(item, spellings);
    return { ...out };
  }
  // JSON.stringify is the provider's scalar spelling, including exponent notation and non-finite numbers -> null.
  return containsSpelling(JSON.stringify(value), spellings) ? withheldContent(spellings) : value;
}

/** Validate actual serialized bytes, exempting only matches wholly inside a schema-key token, as before. */
function validateMaskedJson(value: JsonValue, spellings: readonly string[]): void {
  const text = JSON.stringify(value);
  const longest = spellingStarts(text, spellings);
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '"') {
      if (longest[index] !== 0) refuseProtectedContent();
      continue;
    }
    const start = index;
    index += 1;
    while (index < text.length && text[index] !== '"') {
      if (text[index] === "\\") index += 1;
      index += 1;
    }
    const key = text[index + 1] === ":";
    for (let at = start; at <= index; at += 1) {
      const length = longest[at]!;
      if (length !== 0 && (!key || at + length > index + 1)) refuseProtectedContent();
    }
  }
}


/** Retains the public leaf-mask API's identity and fresh-collection contract. Provider entry points use the scoped API below. */
export function maskModelRequestSecrets(request: ModelRequest): ModelRequest {
  return maskRequestFromCollection(request, collectKnownSecretValues());
}

interface ProviderMaskSnapshot {
  spellings: readonly string[];
  complete: boolean; readonly values: Set<string>;
}
interface ProviderTextRange { readonly start: number; readonly end: number }
/** Exclusions are positional provenance, not a search for JSON-looking substrings in ordinary tool text. */
export interface ProviderTextPiece {
  readonly text: string;
  readonly excluded: readonly ProviderTextRange[];
}
const providerMaskSnapshots = new WeakMap<object, ProviderMaskSnapshot>();

const sensitiveEnvNameCache = new Map<string, boolean>();
function isSensitiveEnvNameCached(name: string): boolean {
  const cached = sensitiveEnvNameCache.get(name);
  if (cached !== undefined) return cached;
  const result = isSensitiveSecretFieldName(name, [], { passphrase: true });
  if (sensitiveEnvNameCache.size >= 4096) sensitiveEnvNameCache.clear();
  sensitiveEnvNameCache.set(name, result);
  return result;
}

/** The environment's variable names at the last provider collection, and the credential-named ones among them, in order. */
let providerEnvNames: { readonly names: readonly string[]; readonly sensitive: readonly string[] } | undefined;

/** The credential-named environment variables: their names are classified again only when the set of names changed. */
function sensitiveProviderEnvNames(): readonly string[] {
  const names = Object.keys(process.env);
  const previous = providerEnvNames;
  if (previous !== undefined && sameStringList(previous.names, names)) return previous.sensitive;
  const sensitive = names.filter((name) => isSensitiveEnvNameCached(name));
  providerEnvNames = { names, sensitive };
  return sensitive;
}

/**
 * The values and completeness `collectKnownSecretValues()` returns, for one provider dispatch, without walking every
 * environment variable through the credential-name check on each model call. Every call still reads the current value
 * of each credential-named variable and calls every registered source, so a changed or added value, a new
 * credential-named variable and a source that changed or stopped answering all count on the very next call.
 */
function collectProviderSecretValues(): { values: string[]; complete: boolean } {
  const values = new Set<string>();
  let complete = true;
  try {
    for (const name of sensitiveProviderEnvNames()) {
      const value = process.env[name];
      if (typeof value === "string" && value.length >= KNOWN_SECRET_ENV_MIN_LENGTH) values.add(value);
    }
  } catch { complete = false; }
  if (!collectSourceSecretValues(values)) complete = false;
  return { values: [...values], complete };
}

/**
 * The last provider collection's values and their spellings, reused (the same array) while the values are unchanged
 * and no source is registered, as before. With a registered source each collection spells its values again.
 */
let providerSpellings: { readonly values: readonly string[]; readonly spellings: readonly string[] } | undefined;

function providerSpellingsFor(values: readonly string[]): readonly string[] {
  const previous = providerSpellings;
  if (sources.size === 0 && previous !== undefined && sameStringList(previous.values, values)) return previous.spellings;
  const spellings = cachedSpellingsForValues(values).spellings;
  providerSpellings = { values: [...values], spellings };
  return spellings;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

/**
 * CLASS INVARIANT: protected provider text contains no known spelling from this collected snapshot AFTER
 * every event render, part/tool join, system-prompt assembly and media-placeholder composition. A leaf mask
 * is not an egress check. All such composition goes through composeProviderText, including after projection.
 * User/assistant text, protocol ids and schema-key tokens retain their exclusions. Binary bytes stay binary.
 * Private, per-dispatch clones carry provenance; never tag caller-owned objects (concurrent requests may share
 * those objects with different snapshots or roles). No credential or masking policy is added to wire objects.
 */
export function maskModelRequestForProvider(request: ModelRequest): ModelRequest {
  // Delegating providers retain the outer dispatch's snapshot rather than recollecting between stages.
  const existing = providerMaskSnapshots.get(request); if (existing !== undefined) return remaskProviderRequest(request, existing);
  const collection = collectProviderSecretValues();
  // The spellings array is shared, never copied: its identity carries which spellings are URI-encoded forms
  // (percentSpellings), so a copy would stop masking percent-encoded variants. Snapshots replace it, never mutate it.
  const spellings = providerSpellingsFor(collection.values);
  const snapshot: ProviderMaskSnapshot = { spellings, complete: collection.complete, values: new Set(collection.values) };
  return bindProviderRequest(maskRequestFromCollection(request, collection, spellings), snapshot);
}

function bindProviderMessage(message: Message, snapshot: ProviderMaskSnapshot): Message {
  if (!hasProtectedProviderContent(message)) return message;
  const whole = wholeProtectedProviderMessage(message);
  const content = typeof message.content === "string" ? message.content : message.content.map((part) => {
    if (!whole && !providerProtectedOrigins.has(part)) return part;
    const copy = copyProviderOrigin(part, { ...part });
    providerProtectedOrigins.add(copy);
    providerMaskSnapshots.set(copy, snapshot);
    return copy;
  });
  if (whole && typeof content !== "string") providerMaskSnapshots.set(content, snapshot);
  const copy = copyProviderOrigin(message, { ...message, content });
  if (whole) {
    providerProtectedOrigins.add(copy);
    providerMaskSnapshots.set(copy, snapshot);
    if (typeof content === "string" && providerTextMasters.get(copy) === undefined && snapshot.complete) {
      boundCleanText.set(copy, { spellings: snapshot.spellings, complete: snapshot.complete, text: content });
    }
  }
  return copy;
}
function copyRequestWithMessages(request: ModelRequest, messages: Message[]): ModelRequest {
  const copy = { ...request, messages };
  // Preserve non-enumerable fields without reading accessors; only Responses validates truncation.
  const truncation = Object.getOwnPropertyDescriptor(request, "truncation");
  if (truncation !== undefined && truncation.enumerable === false) {
    Object.setPrototypeOf(truncation, null);
    copyTruncationDescriptor(request, copy, truncation);
  }
  carryMcpApproverDescriptor(request, copy);
  return copy;
}
/**
 * The runtime attaches `mcpApprover` non-enumerably, so a spread copy drops it. Carry the source's own non-enumerable
 * descriptor (without reading it) to a copy that has no field of that name; a dropped approver would turn approvals
 * into denials.
 */
function carryMcpApproverDescriptor(source: ModelRequest, target: ModelRequest): void {
  if (source === target || !Object.isExtensible(target) || Object.hasOwn(target, "mcpApprover")) return;
  const approver = Object.getOwnPropertyDescriptor(source, "mcpApprover");
  if (approver !== undefined && approver.enumerable === false) {
    Object.setPrototypeOf(approver, null);
    Object.defineProperty(target, "mcpApprover", approver);
  }
}
function bindProviderRequest(request: ModelRequest, snapshot: ProviderMaskSnapshot): ModelRequest {
  const messages = request.messages.map((message) => bindProviderMessage(message, snapshot));
  providerMaskSnapshots.set(messages, snapshot);
  const copy = copyRequestWithMessages(request, messages);
  providerMaskSnapshots.set(copy, snapshot);
  providerBoundState.set(copy, {
    snapshot,
    spellings: snapshot.spellings,
    complete: snapshot.complete,
    messages,
    messageRefs: messages.slice()
  });
  return copy;
}
/** Carry the SAME snapshot through structural projection/retry; do not collect again. */
export function carryProviderRequestMask(source: ModelRequest, target: ModelRequest): ModelRequest {
  const snapshot = providerMaskSnapshots.get(source);
  // Structural spreads omit non-enumerable truncation; retain its descriptor without evaluating it.
  if (snapshot !== undefined && !Object.hasOwn(target, "truncation")) {
    const truncation = Object.getOwnPropertyDescriptor(source, "truncation");
    if (truncation !== undefined && truncation.enumerable === false) {
      target = { ...target };
      Object.setPrototypeOf(truncation, null);
      copyTruncationDescriptor(source, target, truncation);
    }
  }
  if (snapshot === undefined) {
    carryMcpApproverDescriptor(source, target);
    return target;
  }
  if (source !== target && isRequestBoundClean(source, snapshot) && targetHasSameMessages(source, target)) {
    const copy = copyRequestWithMessages(target, target.messages);
    providerMaskSnapshots.set(copy, snapshot);
    providerBoundState.set(copy, {
      snapshot,
      spellings: snapshot.spellings,
      complete: snapshot.complete,
      messages: copy.messages,
      messageRefs: copy.messages.slice()
    });
    carryMcpApproverDescriptor(source, copy);
    return copy;
  }
  const carried = remaskProviderRequest(target, snapshot, source !== target);
  carryMcpApproverDescriptor(source, carried);
  return carried;
}
/** A serializer may replace a media part without losing the message's protected origin. */
export function carryProviderMessageMask(source: Message, target: Message): Message {
  const snapshot = providerMaskSnapshots.get(source);
  if (snapshot === undefined || source === target) return target;
  const copy = { ...target };
  if (wholeProtectedProviderMessage(source)) providerProtectedOrigins.add(copy);
  // A structural clone keeps the mixed-text recipe; a replacement content does not restore stale text.
  if (ownField(source, "content") === ownField(target, "content")) copyProviderOrigin(source, copy);
  return bindProviderMessage(copy, snapshot);
}
/** Explicit protocol/assistant span within a protected fallback, never an exemption for the entire fallback. */
export function providerExcludedText(text: string): ProviderTextPiece {
  return { text, excluded: [{ start: 0, end: text.length }] };
}
function providerLiteralText(text: string): ProviderTextPiece { return { text, excluded: [] }; }

/** Preserve the positions of JSON member names when the payload becomes embedded provider text. */
export function providerContentText(part: ContentPart): ProviderTextPiece {
  if (part.type === "text") return providerLiteralText(part.text);
  if (part.type === "search_result") return providerLiteralText(part.content.map((block) => block.text).join("\n"));
  if (part.type !== "event") return providerLiteralText((["image", "audio", "video", "file"].includes(part.type) ? ownField(part, "url") : undefined) ?? `[${part.type}:${ownField(part, "mimeType") ?? "unknown"}]`);
  const prefix = `${part.name}: `;
  const json = JSON.stringify(part.payload);
  const excluded: ProviderTextRange[] = [];
  for (let index = 0; index < json.length; index += 1) {
    if (json[index] !== '"') continue;
    const start = index;
    index += 1;
    while (index < json.length && json[index] !== '"') {
      if (json[index] === "\\") index += 1;
      index += 1;
    }
    if (json[index + 1] === ":") excluded.push({ start: prefix.length + start, end: prefix.length + index + 1 });
  }
  return { text: prefix + json, excluded };
}
/**
 * Returns a message's content as one provider text piece, its parts joined by newlines, with the ranges that
 * credential masking leaves alone marked as excluded, such as JSON member names in event parts and the unprotected
 * parts of a message that also has protected parts. A message of a masked request comes back already masked.
 */
export function providerMessageText(message: Message): ProviderTextPiece {
  const master = providerTextMasters.get(message);
  const snapshot = providerMaskSnapshots.get(message);
  if (master !== undefined && snapshot !== undefined) return renderProviderTextMaster(master, snapshot.spellings, snapshot.complete);
  const content = ownField(message, "content");
  if (!wholeProtectedProviderMessage(message) && Array.isArray(content) && hasProtectedProviderContent(message)) {
    return joinProviderText(content.map((part) => {
      const piece = providerContentText(part);
      const held = providerMaskSnapshots.get(part);
      return held === undefined ? providerExcludedText(piece.text) : renderProviderTextMaster(piece, held.spellings, held.complete);
    }), "\n");
  }
  return typeof message.content === "string" ? providerLiteralText(message.content)
    : joinProviderText(message.content.map(providerContentText), "\n");
}
/**
 * Joins strings and provider text pieces with `separator` into one piece, moving each piece's excluded ranges to
 * their place in the joined text. A string joins with no excluded range.
 */
export function joinProviderText(pieces: readonly (string | ProviderTextPiece)[], separator: string): ProviderTextPiece {
  let text = "";
  const excluded: ProviderTextRange[] = [];
  for (let index = 0; index < pieces.length; index += 1) {
    if (index !== 0) text += separator;
    const input = pieces[index]!;
    const piece = typeof input === "string" ? providerLiteralText(input) : input;
    for (const range of piece.excluded) excluded.push({ start: text.length + range.start, end: text.length + range.end });
    text += piece.text;
  }
  return { text, excluded };
}

/**
 * The sole protected-text composition boundary. It composes FIRST, then masks with the dispatch snapshot,
 * and validates both returned text and its JSON string spelling. Unbound objects are ordinary public rendering
 * utilities/budget estimates or excluded user/assistant origins, not a fresh implicit credential collection.
 * A new serializer must pass its bound request/message/part, and carry provenance through any clone.
 */
export function composeProviderText(origin: object, pieces: readonly (string | ProviderTextPiece)[], separator = ""): string {
  if (pieces.length === 0) return "";
  const snapshot = providerMaskSnapshots.get(origin);
  if (snapshot === undefined) return pieces.length === 1 && typeof pieces[0] === "string" ? pieces[0] : joinProviderText(pieces, separator).text;
  if (pieces.length === 1 && typeof pieces[0] === "string") {
    const clean = boundCleanText.get(origin);
    if (clean !== undefined && clean.spellings === snapshot.spellings && clean.complete === snapshot.complete && clean.text === pieces[0] && providerTextMasters.get(origin) === undefined) {
      return pieces[0];
    }
  }
  let piece = joinProviderText(pieces, separator);
  const master = providerTextMasters.get(origin);
  if (master !== undefined && piece.text === ownField(origin, "content")) piece = master;
  return renderProviderTextMaster(piece, snapshot.spellings, snapshot.complete).text;
}

/** Render an immutable fragment master, retaining exclusions after replacements change offsets. */
function renderProviderTextMaster(master: ProviderTextPiece, spellings: readonly string[], complete: boolean): ProviderTextPiece {
  const piece = complete ? master : withholdProviderTextMaster(master, spellings);
  const compiled = compiledSpellings(spellings);
  const may = textMayMatchCompiled(piece.text, compiled);
  let masked: ProviderTextPiece;
  if (!may.exact && !may.percent) {
    masked = piece;
  } else {
    const longest = new Uint32Array(piece.text.length);
    if (may.exact) collectSpellingStarts(compiled.exact, piece.text, longest);
    if (may.percent) collectPercentSpellingStarts(compiled.percent, piece.text, longest);
    const output: (string | ProviderTextPiece)[] = [];
    let from = 0;
    for (let at = 0; at < piece.text.length;) {
      const length = longest[at]!;
      if (length === 0 || providerRangeExcluded(piece, at, length)) { at += 1; continue; }
      output.push(sliceProviderText(piece, from, at), REDACTED_PLACEHOLDER);
      at += length;
      from = at;
    }
    if (from === 0) {
      masked = piece;
    } else {
      output.push(sliceProviderText(piece, from, piece.text.length));
      masked = joinProviderText(output, "");
      assertProviderTextSafe(masked, spellings);
    }
  }
  // JSON string escaping changes the offsets of exempt tokens; carry those offsets, not a schema-key heuristic.
  const jsonText = JSON.stringify(masked.text);
  const jsonMay = textMayMatchCompiled(jsonText, compiled);
  if (jsonMay.exact || jsonMay.percent) {
    const serialized: ProviderTextPiece = {
      text: jsonText,
      excluded: masked.excluded.map((range) => ({
        start: JSON.stringify(maskSlice(masked.text, 0, range.start)).length - 1,
        end: JSON.stringify(maskSlice(masked.text, 0, range.end)).length - 1
      }))
    };
    assertProviderTextSafe(serialized, spellings);
  }
  return masked;
}
function providerRangeExcluded(piece: ProviderTextPiece, at: number, length: number): boolean {
  return piece.excluded.some((range) => at >= range.start && at + length <= range.end);
}
function sliceProviderText(piece: ProviderTextPiece, start: number, end: number): ProviderTextPiece {
  return {
    text: maskSlice(piece.text, start, end),
    excluded: piece.excluded.filter((range) => range.start >= start && range.end <= end)
      .map((range) => ({ start: range.start - start, end: range.end - start }))
  };
}
function assertProviderTextSafe(piece: ProviderTextPiece, spellings: readonly string[]): void {
  const longest = spellingStarts(piece.text, spellings);
  for (let at = 0; at < piece.text.length; at += 1) {
    if (longest[at] !== 0 && !providerRangeExcluded(piece, at, longest[at]!)) refuseProtectedContent();
  }
}

/** Refresh only at an attempt/recovery boundary. All derivatives share this monotone dispatch carrier.
 * Rotated-out values remain held; newly collected values are added before rebuilding protected text.
 * An incomplete observation is sticky for this dispatch, never upgraded by a later complete read.
 * This is not a final body serializer: cross-token wire composition remains outside this boundary.
 */
export function refreshProviderRequestMask(request: ModelRequest): ModelRequest {
  const snapshot = providerMaskSnapshots.get(request);
  if (snapshot === undefined) return maskModelRequestForProvider(request);
  const collected = collectKnownSecretValues();
  let changed = false;
  for (const value of collected.values) {
    if (!snapshot.values.has(value)) { snapshot.values.add(value); changed = true; }
  }
  snapshot.complete = snapshot.complete && collected.complete;
  if (changed) snapshot.spellings = cachedSpellingsForValues([...snapshot.values]).spellings;
  return remaskProviderRequest(request, snapshot);
}

function remaskProviderRequest(request: ModelRequest, snapshot: ProviderMaskSnapshot, bind = false): ModelRequest {
  if (!bind && isRequestBoundClean(request, snapshot)) return request;
  const masked = maskRequestFromCollection(request, { values: [...snapshot.values], complete: snapshot.complete }, snapshot.spellings);
  return bind || masked !== request ? bindProviderRequest(masked, snapshot) : request;
}

// Identity, not an error message or caller-controlled property, makes masking refusal terminal.
const providerMaskRefusals = new WeakSet<object>();
/**
 * True when `error` is the error credential masking throws when it cannot produce provider text free of a known
 * credential. The check is by identity, so another error with the same message is not one.
 */
export function isProviderMaskRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && providerMaskRefusals.has(error);
}

/**
 * A protected origin is not a role. These marks and fragment masters exist only on dispatch-private
 * clones, never in metadata, symbols, wire fields or caller-owned objects. Part marks allow a user
 * message to contain protected parts without making its genuinely user-origin siblings protected.
 */
const providerProtectedOrigins = new WeakSet<object>();
// A placement subtype, not caller metadata: only transient cache hints carry it.
const providerPromptCacheHintOrigins = new WeakSet<object>();

/**
 * Read-only origin query for caller-turn and authority boundaries. A marked provider
 * message is generated context, not a caller request or confirmation, even with role
 * "user". Do not infer origin from its text, metadata, or protected content parts.
 */
export function isProtectedProviderMessageOrigin(message: unknown): boolean {
  return typeof message === "object" && message !== null && providerProtectedOrigins.has(message);
}

/** Internal placement query; the public protected-origin query remains kind-independent. */
export function isPromptCacheHintOrigin(message: unknown): boolean {
  return typeof message === "object" && message !== null
    && isProtectedProviderMessageOrigin(message) && providerPromptCacheHintOrigins.has(message);
}
const providerTextMasters = new WeakMap<object, ProviderTextPiece>();

function wholeProtectedProviderMessage(message: Message): boolean {
  const role = ownField(message, "role");
  return role === "tool" || role === "system" || role === "developer" || providerProtectedOrigins.has(message);
}
function hasProtectedProviderContent(message: Message): boolean {
  if (wholeProtectedProviderMessage(message)) return true;
  const content = ownField(message, "content");
  return Array.isArray(content) && content.some((part) => providerProtectedOrigins.has(part));
}
/** Only call with a newly allocated target; the source may be caller-owned and is never marked. */
function copyProviderOrigin<T extends object>(source: object, target: T): T {
  if (providerProtectedOrigins.has(source)) providerProtectedOrigins.add(target);
  if (providerPromptCacheHintOrigins.has(source)) providerPromptCacheHintOrigins.add(target);
  const master = providerTextMasters.get(source);
  if (master !== undefined) providerTextMasters.set(target, master);
  const snapshot = providerMaskSnapshots.get(source);
  if (snapshot !== undefined) providerMaskSnapshots.set(target, snapshot);
  return target;
}

/**
 * Protect newly generated platform context before its first dispatch, independently of role.
 */
export function protectProviderMessageOrigin(message: Message, originKind?: "prompt-cache-hint"): Message {
  const copy = copyProviderOrigin(message, { ...message });
  providerProtectedOrigins.add(copy);
  if (originKind === "prompt-cache-hint") providerPromptCacheHintOrigins.add(copy);
  return copy;
}

function maskProtectedProviderPart(part: ContentPart, spellings: readonly string[], complete: boolean): ContentPart {
  const masked: ContentPart = complete ? maskPart(part, spellings) : { type: "text", text: withheldContent(spellings) };
  return masked === part ? part : copyProviderOrigin(part, masked);
}
function maskProtectedProviderMessage(message: Message, spellings: readonly string[], complete: boolean): Message {
  const sKey = spellingCacheKeys.get(spellings);
  const memoKey = sKey === undefined ? undefined : `${sKey}:${complete ? "1" : "0"}`;
  const role = ownField(message, "role");
  const originalContent = ownField(message, "content");
  const master = providerTextMasters.get(message);
  const whole = wholeProtectedProviderMessage(message);
  if (memoKey !== undefined) {
    const hit = lookupMessageMaskMemo(message, memoKey, role, originalContent, master, whole);
    if (hit !== undefined) return hit;
  }
  let result: Message;
  if (master !== undefined) {
    const content = renderProviderTextMaster(master, spellings, complete).text;
    result = content === originalContent ? message : copyProviderOrigin(message, { ...message, content });
  } else if (whole) {
    if (!complete) {
      const content = withheldContent(spellings);
      result = content === originalContent ? message : copyProviderOrigin(message, { ...message, content });
    } else {
      const masked = maskMessage(message, spellings);
      result = masked === message ? message : copyProviderOrigin(message, masked);
    }
  } else if (!Array.isArray(originalContent)) {
    result = message;
  } else {
    const content = originalContent.map((part) => providerProtectedOrigins.has(part) ? maskProtectedProviderPart(part, spellings, complete) : part);
    result = content.every((part, index) => part === originalContent[index]) ? message : copyProviderOrigin(message, { ...message, content });
  }
  if (memoKey !== undefined) {
    storeMessageMaskMemo(message, result, memoKey, role, originalContent, master, whole);
  }
  return result;
}

/**
 * Mixed folds retain a private fragment master, not a tainted whole user string. Every carried
 * refresh rebuilds from it using the current union. Explicit user/assistant/protocol spans remain
 * excluded even after replacement changes their offsets or incompleteness withholds protected gaps.
 */
export function deriveProviderTextMessage(origin: object, target: Message, pieces: readonly (string | ProviderTextPiece)[]): Message {
  const master = joinProviderText(pieces, "");
  const copy: Message = { ...target, content: master.text };
  const snapshot = providerMaskSnapshots.get(origin);
  if (snapshot === undefined) return copy;
  providerProtectedOrigins.add(copy);
  providerTextMasters.set(copy, master);
  return bindProviderMessage(maskProtectedProviderMessage(copy, snapshot.spellings, snapshot.complete), snapshot);
}

/** A wholly protected bridge message (including all its parts), allocated privately from a bound origin. */
export function deriveProviderMessage(origin: object, target: Message): Message {
  const snapshot = providerMaskSnapshots.get(origin);
  if (snapshot === undefined) return target;
  const copy = { ...target };
  providerProtectedOrigins.add(copy);
  return bindProviderMessage(maskProtectedProviderMessage(copy, snapshot.spellings, snapshot.complete), snapshot);
}

function withholdProviderTextMaster(master: ProviderTextPiece, spellings: readonly string[]): ProviderTextPiece {
  const pieces: ProviderTextPiece[] = [];
  let from = 0;
  for (const range of master.excluded) {
    if (range.start > from) pieces.push(providerLiteralText(withheldContent(spellings)));
    pieces.push(providerExcludedText(maskSlice(master.text, range.start, range.end)));
    from = range.end;
  }
  if (from < master.text.length || pieces.length === 0) pieces.push(providerLiteralText(withheldContent(spellings)));
  return joinProviderText(pieces, "");
}

// ── The model skeptic's prompt ────────────────────────────────────────────────────────────────────────────────────────
// Declared at the end of the file so that no line the docs cite above moves.

/**
 * The model skeptic's whole prompt (`createModelAdversarialVerifier`) masked as one unit against one collection of the
 * known credential values. The prompt carries the run's transcript entries of every role (system, user, assistant,
 * tool) inside the one message the injected `generate` sends, so the protected-origin rule of
 * {@link maskModelRequestForProvider} cannot tell them apart: every known value is masked in the whole text, in every
 * spelling of {@link secretValueSpellingsOf}. A prompt without a match comes back as the same string. An incomplete
 * source, or a marker collision, refuses with the error {@link isProviderMaskRefusal} recognizes, so the skeptic sends
 * no prompt and its `onError` decides the check.
 */
export function maskModelSkepticPromptForProvider(prompt: string): string {
  const { values, complete } = collectKnownSecretValues();
  if (!complete) refuseProtectedContent();
  return values.length === 0 ? prompt : maskKnownSecretSpellings(prompt, cachedSpellingsForValues(values).spellings);
}


// ── Incremental memoization and fast prefilter caches ────────────────────────────────────────────────────────────────

const EXACT_PREFILTER_MAX_PATTERNS = 128;
const EXACT_PREFILTER_MAX_LENGTH = 512;
const MAX_SPELLINGS_CACHE_ENTRIES = 64;
const maskingIndexOf = String.prototype.indexOf;

function maskIndexOf(text: string, part: string): number {
  return maskingApply(maskingIndexOf, text, [part]) as number;
}

interface CachedSpellingsEntry {
  readonly spellings: readonly string[];
  readonly key: string;
}

const compiledSpellingsByKey = new Map<string, CompiledSpellings>();
const spellingCacheKeys = new WeakMap<readonly string[], string>();

function cachedSpellingsForValues(values: readonly string[]): CachedSpellingsEntry {
  const spellings = secretValueSpellings(values);
  return { spellings, key: spellingCacheKeys.get(spellings) ?? "" };
}

function textMayMatchCompiled(text: string, compiled: CompiledSpellings): { readonly exact: boolean; readonly percent: boolean } {
  const percent = compiled.hasPercent && maskIndexOf(text, "%") !== -1;
  if (compiled.exact.next.size === 0) return { exact: false, percent };
  if (!compiled.prefilterExact) return { exact: true, percent };
  const patterns = compiled.exactPatterns;
  for (let index = 0; index < patterns.length; index += 1) {
    if (maskIndexOf(text, patterns[index]!) !== -1) return { exact: true, percent };
  }
  return { exact: false, percent };
}

interface ProviderBoundState {
  readonly snapshot: ProviderMaskSnapshot;
  readonly spellings: readonly string[];
  readonly complete: boolean;
  readonly messages: readonly Message[];
  readonly messageRefs: readonly Message[];
}

const providerBoundState = new WeakMap<ModelRequest, ProviderBoundState>();
const boundCleanText = new WeakMap<object, { readonly spellings: readonly string[]; readonly complete: boolean; readonly text: string }>();

function sameMessageRefs(a: readonly Message[], b: readonly Message[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function isRequestBoundClean(request: ModelRequest, snapshot: ProviderMaskSnapshot): boolean {
  const bound = providerBoundState.get(request);
  if (bound === undefined) return false;
  return bound.snapshot === snapshot
    && bound.spellings === snapshot.spellings
    && bound.complete === snapshot.complete
    && request.messages === bound.messages
    && sameMessageRefs(request.messages, bound.messageRefs);
}

function targetHasSameMessages(source: ModelRequest, target: ModelRequest): boolean {
  const bound = providerBoundState.get(source);
  if (bound === undefined) return false;
  return sameMessageRefs(target.messages, bound.messageRefs);
}

interface MessageMaskMemo {
  readonly key: string;
  readonly role: unknown;
  readonly content: unknown;
  readonly master: ProviderTextPiece | undefined;
  readonly whole: boolean;
  readonly partRefs: readonly ContentPart[] | undefined;
  readonly partTexts: readonly string[] | undefined;
  readonly partProtected: readonly boolean[] | undefined;
  readonly masked: Message;
}

const messageMaskMemo = new WeakMap<Message, MessageMaskMemo>();

function captureMemoizableParts(content: unknown): {
  readonly partRefs: readonly ContentPart[];
  readonly partTexts: readonly string[];
  readonly partProtected: readonly boolean[];
} | undefined {
  if (!Array.isArray(content)) return undefined;
  const partRefs: ContentPart[] = [];
  const partTexts: string[] = [];
  const partProtected: boolean[] = [];
  for (let index = 0; index < content.length; index += 1) {
    const part = content[index] as ContentPart;
    if (part === null || typeof part !== "object" || ownField(part, "type") !== "text") return undefined;
    const text = ownField(part, "text");
    if (typeof text !== "string") return undefined;
    partRefs.push(part);
    partTexts.push(text);
    partProtected.push(providerProtectedOrigins.has(part));
  }
  return { partRefs, partTexts, partProtected };
}

function lookupMessageMaskMemo(
  message: Message,
  key: string,
  role: unknown,
  content: unknown,
  master: ProviderTextPiece | undefined,
  whole: boolean
): Message | undefined {
  const memo = messageMaskMemo.get(message);
  if (memo === undefined || memo.key !== key || memo.role !== role || memo.content !== content || memo.master !== master || memo.whole !== whole) {
    return undefined;
  }
  if (memo.partRefs !== undefined) {
    if (!Array.isArray(content) || content.length !== memo.partRefs.length) return undefined;
    for (let index = 0; index < content.length; index += 1) {
      const part = content[index] as ContentPart;
      if (part !== memo.partRefs[index]) return undefined;
      if (ownField(part, "type") !== "text" || ownField(part, "text") !== memo.partTexts![index]) return undefined;
      if (providerProtectedOrigins.has(part) !== memo.partProtected![index]) return undefined;
    }
  }
  return memo.masked;
}

function storeMessageMaskMemo(
  message: Message,
  masked: Message,
  key: string,
  role: unknown,
  content: unknown,
  master: ProviderTextPiece | undefined,
  whole: boolean
): void {
  if (typeof content === "string") {
    messageMaskMemo.set(message, { key, role, content, master, whole, partRefs: undefined, partTexts: undefined, partProtected: undefined, masked });
    if (masked !== message) {
      const maskedContent = ownField(masked, "content");
      if (typeof maskedContent === "string") {
        messageMaskMemo.set(masked, {
          key,
          role: ownField(masked, "role"),
          content: maskedContent,
          master: providerTextMasters.get(masked),
          whole: wholeProtectedProviderMessage(masked),
          partRefs: undefined,
          partTexts: undefined,
          partProtected: undefined,
          masked
        });
      }
    }
    return;
  }
  const captured = captureMemoizableParts(content);
  if (captured === undefined) return;
  messageMaskMemo.set(message, { key, role, content, master, whole, ...captured, masked });
  if (masked !== message) {
    const maskedContent = ownField(masked, "content");
    const maskedCaptured = captureMemoizableParts(maskedContent);
    if (maskedCaptured !== undefined) {
      messageMaskMemo.set(masked, {
        key,
        role: ownField(masked, "role"),
        content: maskedContent,
        master: providerTextMasters.get(masked),
        whole: wholeProtectedProviderMessage(masked),
        ...maskedCaptured,
        masked
      });
    }
  }
}
