// A step panel and the composer on a phone (JOURNEY-STUDIO step 4): while a step panel is open in the story's
// place, the composer folds to its one line (the box and Send), as it does while the story is read scrolled up, so the
// panel's Why is not left under it. A tap on the box opens it whole and a problem keeps it open (the same rule). A wide
// window keeps the composer as it is: only the phone block names the step panel. The browser check is
// e2e/step-why-composer.spec.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const uncommented = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const phone = (css: string) => [...css.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((found) => found[1]!).join("\n");
const rules = (css: string) => [...uncommented(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((found) => ({ selector: found[1]!.trim(), body: found[2]! }));
const STEP_PANEL = ".story:has(>.story-replaced>.step-view)";

describe("a step panel and the composer on a phone", () => {
  const input = read("../input/input.css");
  const block = phone(input);

  it("folds the composer to one line, 56 px tall, while a step panel is open in the story's place", () => {
    const fold = rules(block).find((item) => item.selector.includes(STEP_PANEL) && item.selector.endsWith(">form.composer:not(:focus-within,:has([role=\"alert\"]))"));
    expect(fold, "the phone block folds the composer while a step panel is open").toBeDefined();
    expect(/height:\s*56px/.test(fold!.body) && /overflow:\s*hidden/.test(fold!.body), "the folded composer is one 56 px line").toBe(true);
    // Every part of the fold (the line, the box, what it hides) holds for the step panel as for the story read scrolled up.
    const scrolledUp = rules(block).filter((item) => item.selector.includes('.story:has(>.story-scroll[data-following="false"])') && item.selector.includes("form.composer"));
    expect(scrolledUp.length).toBeGreaterThan(0);
    for (const item of scrolledUp) expect(item.selector, "the step panel folds the composer as the story read scrolled up does").toContain(STEP_PANEL);
  });

  it("keeps the composer whole in a wide window with a step panel open", () => {
    const outside = uncommented(input).replace(/@media \(max-width: 599px\) \{[\s\S]*?\n\}/g, "");
    expect(outside.includes(STEP_PANEL), "no rule outside the phone block names the step panel").toBe(false);
  });
});
