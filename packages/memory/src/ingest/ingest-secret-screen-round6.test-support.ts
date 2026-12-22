import { jwtOf } from "./ingest-secret-screen-round4-sweep.test-support.js";

/**
 * round 6 (fi-security 8b981305, JW-1): a real-size JWT laid out as a table column or as `name: value` lines,
 * one row per slice, the other cells prose (with a `(`, where the token widening stops). One character in the token is
 * a character the folded view changes: a fullwidth letter (NFKC folds it to the ASCII letter), a ZWSP or a U+2060 (the
 * fold removes them). Synthetic test keys only, built by concatenation.
 */
export type FoldMark = "fullwidth" | "zwsp" | "u2060" | "none";

const PROSE = [
  "The nightly job (step one) uploads the build and posts a summary to the team channel for review",
  "Archive the logs (all of them) after the run and keep the last thirty days of reports in storage",
  "The reviewer signs off (by noon) and the release notes go out with the changelog to every team",
  "Rotate the on-call schedule (weekly) and update the runbook when a step in the process changes"
];

/** `jwt` with the mark at `at`: the letter or digit there in its fullwidth form, or an invisible inserted before it. */
export function markToken(jwt: string, mark: FoldMark, at: number): string {
  if (mark === "none") return jwt;
  if (mark === "zwsp") return `${jwt.slice(0, at)}​${jwt.slice(at)}`;
  if (mark === "u2060") return `${jwt.slice(0, at)}⁠${jwt.slice(at)}`;
  // The nearest letter or digit at or after `at` (a `.`, `-` or `_` has a fullwidth form too, but keep to letters).
  let index = at;
  while (index < jwt.length && !/[A-Za-z0-9]/.test(jwt[index]!)) index += 1;
  const unit = jwt.charCodeAt(index);
  return `${jwt.slice(0, index)}${String.fromCharCode(unit + 0xfee0)}${jwt.slice(index + 1)}`;
}

/** The marked token cut into `rows` slices (the mark kept inside its slice). */
function slices(length: number, rows: number, mark: FoldMark, at: number): string[] {
  const jwt = jwtOf(length);
  const size = Math.ceil(jwt.length / rows);
  const cuts: string[] = [];
  for (let start = 0; start < jwt.length; start += size) cuts.push(jwt.slice(start, start + size));
  // Mark inside one slice, so the mark never sits on a row break.
  const target = Math.min(Math.floor(at / size), cuts.length - 1);
  cuts[target] = markToken(cuts[target]!, mark, at - target * size);
  return cuts;
}

/** fi-security's column layout: a header, then one row per slice, `<slice>,<prose>` (or another delimiter). */
export function columnJwtText(length: number, rows: number, mark: FoldMark, at: number, delimiter = ","): string {
  const lines = [`value${delimiter}note`];
  slices(length, rows, mark, at).forEach((slice, row) => lines.push(`${slice}${delimiter}${PROSE[row % PROSE.length]}`));
  return `${lines.join("\n")}\n`;
}

/** The `name: value` layout: `blob: <slice>` lines, each far from the next (`gap` other lines between). */
export function byNameJwtText(length: number, rows: number, mark: FoldMark, at: number, gap = 6): string {
  const lines: string[] = [];
  slices(length, rows, mark, at).forEach((slice, row) => {
    lines.push(`blob: ${slice}`);
    for (let k = 0; k < gap; k += 1) lines.push(`note: ${PROSE[(row + k) % PROSE.length]}`);
  });
  return `${lines.join("\n")}\n`;
}
