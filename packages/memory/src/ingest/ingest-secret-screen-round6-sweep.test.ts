import { describe, expect, it } from "vitest";
import { screensRefuse } from "./ingest-secret-screen-round5.test-support.js";
import { byNameJwtText, columnJwtText } from "./ingest-secret-screen-round6.test-support.js";

/**
 * round 6 (fi-security 8b981305, JW-1) sweep: the changed character at every 16th position of a real-size JWT
 * laid out down a table column or over far-apart `name: value` lines, 10, 20 and 40 rows. Every cell is refused by the
 * ingest's screens (the normalized views and the raw text). Synthetic test keys only.
 */
const MARKS = ["fullwidth", "zwsp", "u2060"] as const;
const LAYOUTS = { column: columnJwtText, byName: byNameJwtText } as const;

describe("JW-1 sweep: the changed character across the token x rows 10/20/40", () => {
  for (const [layout, build] of Object.entries(LAYOUTS)) {
    for (const length of [800, 1500]) {
      it(`${layout}, ${length} chars: every cell refused`, () => {
        const counts: string[] = [];
        let stored = 0;
        for (const rows of [10, 20, 40]) {
          for (const mark of MARKS) {
            let refused = 0;
            let total = 0;
            for (let at = 0; at < length - 2; at += 16) {
              total += 1;
              if (screensRefuse(build(length, rows, mark, at))) refused += 1;
            }
            stored += total - refused;
            counts.push(`${layout} ${length} rows=${rows} ${mark}: ${refused}/${total}`);
          }
        }
        console.log(`JW1-SWEEP ${counts.join("; ")}`);
        expect(stored).toBe(0);
      }, 120_000);
    }
  }
});
