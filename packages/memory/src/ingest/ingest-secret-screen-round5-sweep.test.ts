import { describe, expect, it } from "vitest";
import { SEPARATORS, separatorSweep } from "./ingest-secret-screen-round5.test-support.js";

/**
 * round 5 (fi-security ca58011a, the N-1 class): round 4's sweep re-run with each separator the join reads
 * across. A real-size JWT is wrapped at 76 and its lines joined by the separator; one ZWSP is placed at every 16th
 * position from -600 to +600 around each join. Every cell is refused. (The full step-8 sweep, both widths, is in the
 * round-5 RESULT.) A `+` glued between two pieces is left out: the join reads `a+b` as one piece, so that layout
 * carries no JWT shape with or without the invisible.
 */
describe("N-1 class sweep: a 76-column JWT joined by each class separator, one ZWSP around each join", () => {
  // Every other separator; the rest are in the -part2 file, so the two halves run side by side.
  for (const [name, separator] of Object.entries(SEPARATORS).filter(([key]) => key !== "plus").filter((_, index) => index % 2 === 0)) {
    it(`${name}: every cell refused (800 and 1,500 characters)`, () => {
      for (const length of [800, 1500]) {
        const { total, stored } = separatorSweep(length, 76, separator, 16);
        expect(total).toBeGreaterThan(100);
        expect([name, length, stored]).toEqual([name, length, 0]);
      }
    }, 300_000);
  }
});
