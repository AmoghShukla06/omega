// r8 item 5 (fi-security): the ONE predicate of the matching views and the read scope, isDisplaySkippable, is
// built from Unicode properties (Default_Ignorable_Code_Point, Cf, Cc, Zl, Zp) plus the tag (U+E0000-U+E007F) and
// variation-selector supplement (U+E0100-U+E01EF) blocks, and is a superset of DISPLAY_INVISIBLE_CHARACTERS (what the
// display normalisation deletes) and of the earlier Cc/Cf/Default_Ignorable set. The test enumerates every code point
// 0..U+10FFFF against the property query.
import { describe, expect, it } from "vitest";
import { DISPLAY_INVISIBLE_SOURCE, isDisplaySkippable } from "./environment-variable-name.js";

const PROPERTY_QUERY = /^[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}]$/u;
const EARLIER = /^[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]$/u;
const INVISIBLE = new RegExp(`^${DISPLAY_INVISIBLE_SOURCE}$`, "u");
const inBlocks = (point: number): boolean => (point >= 0xe0000 && point <= 0xe007f) || (point >= 0xe0100 && point <= 0xe01ef);

describe("r8 P2-5: isDisplaySkippable", () => {
  it("equals the property query plus the tag and variation-selector blocks at every code point", () => {
    const differ: string[] = [];
    let count = 0, invisible = 0, earlier = 0;
    for (let point = 0; point <= 0x10ffff; point += 1) {
      const char = String.fromCodePoint(point);
      const expected = PROPERTY_QUERY.test(char) || inBlocks(point);
      const got = isDisplaySkippable(point);
      if (got !== expected && differ.length < 20) differ.push(point.toString(16));
      if (got) count += 1;
      if (INVISIBLE.test(char)) {
        invisible += 1;
        if (!got && differ.length < 20) differ.push(`invisible:${point.toString(16)}`);
      }
      if (EARLIER.test(char)) {
        earlier += 1;
        if (!got && differ.length < 20) differ.push(`earlier:${point.toString(16)}`);
      }
    }
    expect(differ, "code points where the predicate differs, or misses one of today's sets").toEqual([]);
    expect(invisible, "DISPLAY_INVISIBLE_CHARACTERS is not empty").toBeGreaterThan(100);
    expect(earlier, "the earlier set is not empty").toBeGreaterThan(1000);
    expect(count, "the predicate is wider than the earlier set").toBeGreaterThan(earlier);
  }, 120_000);

  it("covers U+2028, U+2029, the tag block and the variation-selector supplement", () => {
    for (const point of [0x2028, 0x2029, 0xe0000, 0xe0001, 0xe0041, 0xe007f, 0xe0100, 0xe01ef, 0xfe0f, 0x034f, 0x00ad, 0x200b, 0x0009, 0x000a, 0x001b, 0x009b]) {
      expect(isDisplaySkippable(point), point.toString(16)).toBe(true);
    }
    for (const point of [0x41, 0x30, 0x20, 0xe1000, 0x2027, 0x1f600, 0xd800, -1, 0x110000]) expect(isDisplaySkippable(point), point.toString(16)).toBe(false);
  });
});
