import { describe, expect, it } from "vitest";
import { INDENTS, sweep } from "./ingest-secret-screen-round4-sweep.test-support.js";

/**
 * round 4, N-1 (P1) and R3-2 (fi-security 7e0a69d5): a 64-column wrapped JWT of 800, 1,200 and 1,500 characters,
 * indented by 0, 1, 4, 9 or 15 spaces or tabs, with one ZWSP at every position from -600 to +600 (step 8) around each
 * wrap. Every cell is refused. The 1,500-character cells are in the -part2 file, so the two halves run side by side.
 */
describe("N-1 sweep: a 64-column wrapped JWT with one ZWSP around each wrap", () => {
  for (const length of [800, 1200]) {
    it(`${length} chars, every indent: every cell refused`, () => {
      const stored: string[] = [];
      let total = 0;
      for (const indent of INDENTS) {
        const cells = sweep(length, 64, indent);
        total += cells.total;
        if (cells.stored.length > 0) stored.push(`${JSON.stringify(indent)}: ${cells.stored.length}/${cells.total}`);
      }
      expect(total).toBeGreaterThan(0);
      expect(stored).toEqual([]);
    }, 600_000);
  }
});
