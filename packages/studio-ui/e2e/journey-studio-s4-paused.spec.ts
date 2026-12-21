// JOURNEY-STUDIO step 4 (walk-lead gdstl4hr GRADE.md line 29): the paused run reads as the lenses ask, end to end
// in Chromium against the BUILT omega dev on a copy of the Studio fixture (scripted, keyless function models), at 1440 and
// at 390 (touch). On the router's map, before any pause point is set, the map's bar says where the ring is; a click on the
// Output (final) card's top ring sets it and the bar says "Saved for next run"; a run that pauses before final, opened
// in the same browser, says its pause points are set on this run and saved for the next run, not only "Saved for next
// run". The bar is its own row above the map: it ends where the map's canvas starts, and nothing is drawn over its words.
// Screenshots go to STUDIO_S2_POLISH_EVIDENCE (s2-polish.ts).

import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, type EngineName } from "./harness.js";
import { PHONE, polishBlock, sideways, WIDE, type Size } from "./s2-polish.js";
import { mapSettled } from "./u3-map.js";

const HINT = "Top-right ring of a card: pause before that step. Bottom-right ring: pause after it.";
const statusOf = (page: Page) => page.locator('.bp-bar > [role="status"]').innerText().then((text) => text.replace(/\s+/g, " ").trim());

async function showMap(page: Page, phone: boolean): Promise<void> {
  const graph = page.getByRole("button", { name: "Graph", exact: true }).or(page.getByRole("radio", { name: "Graph", exact: true })).first();
  if (await graph.isVisible().catch(() => false)) await graph.click();
  if (phone) {
    const map = page.getByRole("radio", { name: "Map", exact: true }).or(page.getByRole("tab", { name: "Map", exact: true })).first();
    if (await map.isVisible().catch(() => false)) await map.click();
  }
  await page.locator(`${S.breakpointDot}[data-bp-node="final"][data-side="before"]`).first().waitFor({ timeout: 20_000 });
  await mapSettled(page);
}

/** The bar's place: it ends at or above the canvas's top, and the point under each of its lines is the bar itself. */
const barPlace = (page: Page) => page.evaluate(() => {
  const bar = document.querySelector<HTMLElement>(".map-view > .bp-bar, .bp-bar")!;
  const canvas = bar.parentElement!.querySelector<HTMLElement>(":scope > .canvas, .react-flow")!;
  const box = bar.getBoundingClientRect(), map = canvas.getBoundingClientRect();
  const lines = [...bar.children].filter((child) => (child as HTMLElement).innerText?.trim()).map((child) => {
    const at = child.getBoundingClientRect();
    const hit = document.elementFromPoint(at.left + Math.min(at.width / 2, 40), at.top + at.height / 2);
    return hit !== null && bar.contains(hit);
  });
  const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')].map((card) => card.getBoundingClientRect());
  const firstCardTop = Math.min(...cards.map((card) => card.top));
  return { barBottom: Math.round(box.bottom), canvasTop: Math.round(map.top), linesOnTop: lines, paddingLeft: getComputedStyle(bar).paddingLeft,
    firstCardBelowBar: firstCardTop >= box.bottom - 1 };
});

describe.each(e2eEngines())("JOURNEY-STUDIO step 4 in %s: the paused run's pause bar (built omega dev; scripted)", (engine: EngineName) => {
  const { found, dev, openPage, finish, shot } = polishBlock(engine, "journey-s4-paused");

  for (const [name, size] of [["1440", WIDE], ["390", PHONE]] as ReadonlyArray<readonly [string, Size]>) {
    it(`at ${name}: the ring hint, Saved for next run, then a paused run says its pause points are set on this run`, async () => {
      const phone = size.width < 600;
      const { watched, page } = await openPage("#/e/router", size);
      await showMap(page, phone);
      const hint = page.getByTestId("pause-hint");
      await expect.poll(() => hint.innerText(), { message: "the bar says where the ring is" }).toBe(HINT);

      const ring = page.locator(`${S.breakpointDot}[data-bp-node="final"][data-side="before"]`).first();
      await ring.click();
      await expect.poll(() => ring.getAttribute("data-on")).toBe("true");
      await expect.poll(() => statusOf(page)).toBe("Saved for next run");
      expect(await hint.count(), "the hint goes once a pause point is set").toBe(0);
      const set = await barPlace(page);
      found[`${name}-set`] = set;
      await shot(page, `s4-${name}-pause-set`);

      const thread = await dev().api<{ id: string }>("/studio/v1/threads", { entryId: "router" });
      const started = await dev().api<{ id?: string; run?: { id: string } }>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, {
        input: { question: "Pause before the answer, A-1003" }, breakpoints: { before: ["final"] }
      });
      const runId = (started.run?.id ?? started.id)!;
      await expect.poll(async () => (await dev().api<{ status: string }>(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status, { timeout: 20_000 }).toBe("paused");
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runId)}`);
      await page.locator('[data-testid="composer-bar"][data-phase="paused"]').waitFor({ timeout: 20_000 });
      await showMap(page, phone);
      await expect.poll(() => statusOf(page), { timeout: 10_000, message: "a paused run's matching pause points" }).toBe("Set on this run and saved for the next run");
      expect(await page.locator('.bp-bar > [role="status"]').innerText()).not.toBe("Saved for next run");
      const paused = await barPlace(page);
      found[`${name}-paused`] = paused;
      expect({ ownRow: paused.barBottom <= paused.canvasTop, linesOnTop: paused.linesOnTop.every(Boolean), firstCardBelowBar: paused.firstCardBelowBar },
        "the bar is its own row above the map, its words are on top, and the first card starts below it").toEqual({ ownRow: true, linesOnTop: true, firstCardBelowBar: true });
      expect(await sideways(page, size.width), "no sideways scroll").toBeLessThanOrEqual(1);
      await shot(page, `s4-${name}-paused`);
      await finish(watched);
    }, 120_000);
  }
});
