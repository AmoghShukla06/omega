import { createMemoryWriteGate } from "../guards/gate.js";
import { OMEGA_MEMORY_SCOPE_REF_PROTOCOL } from "../contracts.js";
import { normalizedSecretViews } from "./write-screen.js";

/**
 * round 4 (fi-security 7e0a69d5, N-1 and R3-2): the sweep of one invisible character's position around every
 * wrap of a line-wrapped real-size JWT. Each cell is the text the ingest screens (the raw text whole and its normalized
 * views) with a ZWSP at one position; a cell passes when the gate refuses it. Synthetic test keys only.
 */
const gate = createMemoryWriteGate();
const scope = { protocol: OMEGA_MEMORY_SCOPE_REF_PROTOCOL, id: "w1", scope: "workspace" as const };
const b64url = (text: string) => Buffer.from(text).toString("base64url");
export function jwtOf(length: number): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const signature = b64url("synthetic-signature-for-tests-only!").slice(0, 43);
  let claims = "";
  let payload = b64url(JSON.stringify({ sub: "test-user", note: claims }));
  while (header.length + payload.length + signature.length + 2 < length) {
    claims += "x" + String(claims.length % 10);
    payload = b64url(JSON.stringify({ sub: "test-user", note: claims }));
  }
  return `${header}.${payload}.${signature}`;
}
const PRE = "Deploy notes for the nightly job. ".repeat(30) + "\ntoken:\n";
const POST = "\nThe job runs nightly and posts a summary. ".repeat(30);
export const INDENTS = ["", " ", "    ", " ".repeat(9), " ".repeat(15), "\t", "\t".repeat(4), "\t".repeat(9), "\t".repeat(15)] as const;

/** The ingest's screens of `text`: the normalized views, then the raw text whole. */
function refused(text: string): boolean {
  const views = normalizedSecretViews(text);
  if (views === undefined || (views.length > 0 && gate.screen({ scope, content: { text: views } }).blocked)) return true;
  return gate.screen({ scope, content: { text } }).blocked;
}

/** The text of one sweep: prose, a `length`-character JWT wrapped at `width` with `indent` before each line, prose. */
export function wrappedJwtText(length: number, width: number, indent: string): { text: string; wraps: number[] } {
  const lines = jwtOf(length).match(new RegExp(`.{1,${width}}`, "g"))!;
  const text = PRE + lines.map((line) => indent + line).join("\n") + POST;
  const wraps: number[] = [];
  let at = PRE.length;
  for (let k = 0; k + 1 < lines.length; k += 1) {
    at += indent.length + lines[k]!.length;
    wraps.push(at);
    at += 1;
  }
  return { text, wraps };
}

/** Every position from -600 to +600 (step `step`) around each wrap, a ZWSP there: the cells that are not refused. */
export function sweep(length: number, width: number, indent: string, step = 8): { total: number; stored: number[] } {
  const { text, wraps } = wrappedJwtText(length, width, indent);
  const positions = new Set<number>();
  for (const wrapAt of wraps) for (let offset = -600; offset <= 600; offset += step) if (wrapAt + offset >= 0 && wrapAt + offset <= text.length) positions.add(wrapAt + offset);
  const stored: number[] = [];
  for (const at of positions) if (!refused(`${text.slice(0, at)}​${text.slice(at)}`)) stored.push(at);
  return { total: positions.size, stored };
}
