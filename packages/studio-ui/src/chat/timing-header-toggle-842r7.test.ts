// round 7 (lens, probe4 at 1440x900, 1280x800 and 1024x768): an agent entry's Graph view lays the Chat/Graph
// toggle (`.agent-graph-bar`, chat.css) over the top right of the map pane. With Timing shown there, the toggle covered
// the words of Timing's header ("1 tool call (not run) · no token counts"). The header leaves room for the toggle at its
// end in the Graph view on a wide window; on a narrow one (599 px and under) the toggle sits in a bar of its own above
// the pane and the header takes the full width. jsdom does not lay out, so this reads chat.css.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "chat/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const narrowAt = css.indexOf("@media (max-width: 599px)");
const declarations = (from: number, to: number) => css.slice(from, to).match(/\.agent-graph \.timing-summary\s*\{([^}]*)\}/)?.[1] ?? "";
const px = (text: string) => Number(/padding-inline-end:\s*(\d+)px/.exec(text)?.[1] ?? Number.NaN);

it("keeps the Timing header's words clear of the Chat/Graph toggle in the Graph view", () => {
  // The toggle: two segments of 12 px padding around "Chat" and "Graph", 16 px from the pane's right edge, which is the
  // Timing body's own 16 px padding. The header reserves at least that toggle's width with a gap.
  const wide = px(declarations(0, narrowAt));
  expect(wide).toBeGreaterThanOrEqual(136);
  expect(wide).toBeLessThanOrEqual(160);
  // The toggle's bar is static on a narrow window: the header takes the full width there.
  expect(px(declarations(narrowAt, css.length))).toBe(0);
});
