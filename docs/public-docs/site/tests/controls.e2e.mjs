/**
 * The code block controls, the new-tab links, the badges and the top tabs, in Chromium, on the
 * pages the r3 grade walked (r7, items 3-5). Needs Playwright; see tests/_e2e.mjs.
 *
 *   OMEGA_LOCAL_PLAYWRIGHT=<dir>/node_modules/playwright PLAYWRIGHT_BROWSERS_PATH=<dir> \
 *     node --test docs/public-docs/site/tests/controls.e2e.mjs
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { accessibleNames, PAGES, startE2e } from "./_e2e.mjs";

let e2e;
before(async () => {
  e2e = await startE2e();
});
after(async () => {
  await e2e?.close();
});

const CONTROLS = ".code-block .copy, .code-test-link, .ask";

test("item 3: every Copy, View test source and Ask control names its file or section, and no two on a page share a name", async () => {
  for (const mode of ["A", "B"]) {
    for (const slug of PAGES) {
      const page = await e2e.open(mode, slug);
      const controls = (await accessibleNames(page, CONTROLS)).filter((control) => !control.ignored);
      const where = `mode ${mode} ${slug}`;
      if (slug.startsWith("cookbook/")) assert.ok(controls.length >= 4, `${where}: ${controls.length} controls`);
      for (const control of controls) {
        assert.doesNotMatch(control.name, /^(?:Copy code|View test source|Ask about this (?:code|section))$/, `${where}: "${control.name}" does not say what it acts on`);
      }
      const files = await page.$$eval(".code-block", (blocks) =>
        blocks.map((block) => [block.querySelector(".code-head .code-source")?.textContent.replace(/^Source: /, "") ?? "", block.querySelector(".copy")?.getAttribute("aria-label") ?? ""])
      );
      for (const [file, copy] of files) if (file && copy) assert.ok(copy.includes(file), `${where}: "${copy}" names ${file}`);
      const names = controls.map((control) => control.name);
      const repeated = names.filter((name, index) => names.indexOf(name) !== index);
      assert.deepEqual(repeated, [], `${where}: names repeat`);
      await page.context().close();
    }
  }
});

test("item 4: every link that opens a new tab says so in its name or description", async () => {
  for (const mode of ["A", "B"]) {
    for (const slug of PAGES) {
      const page = await e2e.open(mode, slug);
      const links = (await accessibleNames(page, 'a[target="_blank"]')).filter((link) => !link.ignored);
      if (mode === "B" && slug.startsWith("cookbook/")) assert.ok(links.length >= 5, `mode B ${slug}: ${links.length} new-tab links`);
      for (const link of links) {
        assert.match(`${link.name} ${link.description}`, /opens in a new tab/, `mode ${mode} ${slug}: "${link.name}" (${link.attributes.href}) does not say it opens a new tab`);
      }
      await page.context().close();
    }
  }
});

test("item 5: every badge's explanation is visible text on the page, not a tooltip alone", async () => {
  for (const mode of ["A", "B"]) {
    for (const slug of PAGES) {
      for (const width of [1440, 390]) {
        const page = await e2e.open(mode, slug, { width });
        const badges = await page.$$eval("article .badge, article .pill", (elements) =>
          elements.map((element) => {
            const help = [...document.querySelectorAll("article .badge-help")].find((candidate) => candidate.textContent.includes(element.textContent));
            const box = help?.getBoundingClientRect();
            return { text: element.textContent, title: element.getAttribute("title"), help: help?.textContent ?? null, shown: Boolean(box && box.width > 0 && box.height > 0 && getComputedStyle(help).visibility === "visible") };
          })
        );
        for (const badge of badges) {
          if (badge.title === null && badge.help === null) continue; // a badge with nothing more to say ("Required")
          assert.equal(badge.title, null, `mode ${mode} ${slug} @${width}: "${badge.text}" explains itself in a tooltip`);
          assert.ok(badge.shown, `mode ${mode} ${slug} @${width}: "${badge.text}" has no visible explanation`);
        }
        await page.context().close();
      }
    }
  }
  for (const slug of ["cookbook/01-first-agent", "get-started/quickstart"]) {
    const narrow = await e2e.open("A", slug, { width: 390 });
    const order = await narrow.$$eval("article > *", (children) => children.slice(0, 6).map((child) => child.className || child.tagName.toLowerCase()));
    const badges = order.indexOf("page-badges");
    if (badges >= 0) assert.equal(order[badges + 1], "badge-help", `${slug} @390: the explanation sits right under its badges (${order.join(", ")})`);
    await narrow.context().close();
  }
  const draft = await e2e.open("A", "reference/configuration");
  assert.match(await draft.textContent("article .badge-help"), /Draft: This page is still being written\./);
  await draft.context().close();
});

test("item 5: at 1440 the focus ring of every top tab is drawn whole, not clipped by the tab bar", async () => {
  for (const theme of ["light", "dark"]) {
    const page = await e2e.open("A", "cookbook/01-first-agent", { width: 1440, theme });
    const count = await page.locator("nav.tabs a").count();
    assert.ok(count > 0, "the page has top tabs");
    for (let index = 0; index < count; index += 1) {
      await page.locator("nav.tabs a").nth(index).focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      const ring = await page.evaluate(() => {
        const link = document.activeElement;
        const bar = link.closest("nav.tabs");
        const style = getComputedStyle(link);
        const grow = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
        const box = link.getBoundingClientRect();
        const clip = bar.getBoundingClientRect();
        return {
          text: link.textContent,
          visible: style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0,
          top: box.top - grow - clip.top,
          bottom: clip.bottom - (box.bottom + grow),
          left: box.left - grow - clip.left,
          right: clip.right - (box.right + grow)
        };
      });
      assert.ok(ring.visible, `${theme}: "${ring.text}" shows a focus ring`);
      for (const side of ["top", "bottom", "left", "right"]) assert.ok(ring[side] >= -0.5, `${theme}: "${ring.text}" ring is clipped at the ${side} by ${-ring[side]}px`);
    }
    await page.context().close();
  }
});
