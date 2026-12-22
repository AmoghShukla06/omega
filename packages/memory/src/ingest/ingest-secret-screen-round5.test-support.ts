import { createMemoryWriteGate } from "../guards/gate.js";
import { OMEGA_MEMORY_SCOPE_REF_PROTOCOL } from "../contracts.js";
import { normalizedSecretViews } from "./write-screen.js";
import { jwtOf } from "./ingest-secret-screen-round4-sweep.test-support.js";

/**
 * round 5 (fi-security ca58011a, the N-1 class): a real-size JWT split by a separator the join reads across
 * (a blank line, a lone space, a tab, `, `, a pipe, a plus sign, a quote, a bracket) with one invisible character in it.
 * Each cell is the text the ingest screens (the raw text whole and its normalized views); a cell passes when the gate
 * refuses it. Synthetic test keys only.
 */
const gate = createMemoryWriteGate();
const scope = { protocol: OMEGA_MEMORY_SCOPE_REF_PROTOCOL, id: "w1", scope: "workspace" as const };
export const PRE = "Deploy notes for the nightly job. ".repeat(30) + "\n";
export const POST = "\nThe job runs nightly and posts a summary. ".repeat(30);
export const ZWSP = "​";

/** The separators of the round-5 sweep, by name: each one a join reads across. */
export const SEPARATORS: Readonly<Record<string, string>> = {
  "blank-line": "\n\n",
  "blank-line-crlf": "\r\n\r\n",
  "blank-line-indent": "\n\n   ",
  space: " ",
  tab: "\t",
  "comma-space": ", ",
  pipe: "|",
  "spaced-pipe": " | ",
  plus: "+",
  "spaced-plus": " + ",
  "double-quote": "\"",
  "single-quote": "'",
  bracket: "[",
  "close-open-bracket": "] [",
  "semicolon-tab": ";\t"
};

/** The ingest's screens of `text`: the normalized views, then the raw text whole. */
export function screensRefuse(text: string): boolean {
  const views = normalizedSecretViews(text);
  if (views === undefined || (views.length > 0 && gate.screen({ scope, content: { text: views } }).blocked)) return true;
  return gate.screen({ scope, content: { text } }).blocked;
}

/** fi-security's layout: the header, `.`, the separator, then the payload and signature, one invisible at `at` of the payload. */
export function splitJwtText(length: number, separator: string, at: number, invisible = ZWSP): string {
  const jwt = jwtOf(length);
  const dot = jwt.indexOf(".") + 1;
  const rest = jwt.slice(dot);
  return `${PRE}${jwt.slice(0, dot)}${separator}${rest.slice(0, at)}${invisible}${rest.slice(at)}${POST}`;
}

/** The JWT wrapped at `width`, its lines joined by `separator`, as the round-4 sweep lays it out (wraps: the joins). */
export function joinedJwtText(length: number, width: number, separator: string): { text: string; wraps: number[] } {
  const lines = jwtOf(length).match(new RegExp(`.{1,${width}}`, "g"))!;
  const head = PRE;
  const text = head + lines.join(separator) + POST;
  const wraps: number[] = [];
  let at = head.length;
  for (let k = 0; k + 1 < lines.length; k += 1) {
    at += lines[k]!.length;
    wraps.push(at);
    at += separator.length;
  }
  return { text, wraps };
}

/** One ZWSP at every position from -600 to +600 (step `step`) around each join: the cells that are not refused. */
export function separatorSweep(length: number, width: number, separator: string, step = 8): { total: number; stored: number } {
  const { text, wraps } = joinedJwtText(length, width, separator);
  const positions = new Set<number>();
  for (const wrapAt of wraps) for (let offset = -600; offset <= 600; offset += step) if (wrapAt + offset >= 0 && wrapAt + offset <= text.length) positions.add(wrapAt + offset);
  let stored = 0;
  for (const at of positions) if (!screensRefuse(`${text.slice(0, at)}${ZWSP}${text.slice(at)}`)) stored += 1;
  return { total: positions.size, stored };
}
