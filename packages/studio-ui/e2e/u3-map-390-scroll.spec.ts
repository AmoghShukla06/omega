// (stfix G5 ruling): the map's 0.85 scale floor stays, and at 390 px the map is never cut off. A graph wider
// than the map panel at the floor makes the panel scroll sideways inside its own box (the page itself never scrolls
// sideways), so the rightmost card is reached by scrolling the panel, not by drawing the map smaller. Modelled on
// u3-map.spec.ts's "at 390 px the map opens readable" case (its page helpers are copied here, its map readers shared
// from u3-map.ts). Built `omega dev` on a copy of the Studio fixture project; scripted and keyless.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { go, mapSettled, mapZoom, shoot, showMap, sidewaysScroll, smallestCardText, startRun, waitCard, waitForRun } from "./u3-map.js";

const QUESTION = { question: "Which lane?" };
const FLOOR = 0.85;

/** The map panel's sideways scroll room and the rightmost card's box against the panel and the window. */
function panelReading(page: Page): Promise<{
  scrollWidth: number; clientWidth: number; scrollLeft: number; overflowX: string;
  card: string; cardLeft: number; cardRight: number; panelLeft: number; panelRight: number; innerWidth: number;
}> {
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('[data-testid="canvas"]')!;
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')];
    const rightmost = cards.reduce((best, card) => card.getBoundingClientRect().right > best.getBoundingClientRect().right ? card : best);
    const box = rightmost.getBoundingClientRect();
    const area = panel.getBoundingClientRect();
    return {
      scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth, scrollLeft: panel.scrollLeft, overflowX: getComputedStyle(panel).overflowX,
      card: rightmost.dataset.nodeId ?? "", cardLeft: box.left, cardRight: box.right, panelLeft: area.left, panelRight: area.left + panel.clientWidth,
      innerWidth: window.innerWidth
    };
  });
}

describe.each(e2eEngines())("the map panel scrolls sideways at the floor in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`u3-map-390-scroll-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
  });

  async function openPage(width = 1440, height = 900): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    return { watched, page };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.errors, "page errors").toEqual([]);
    expect(watched.elsewhere, "requests that left the machine").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    await watched.context.close();
  }

  const routerRun = (extra: Record<string, unknown> = {}) => startRun(dev, "/studio/v1/runs", { entry: "router", input: QUESTION, ...extra });

  it("at 390 px the map stays at the 0.85 floor and its panel scrolls sideways to the rightmost card; the page never does", async () => {
    const runId = await routerRun();
    await waitForRun(dev, runId, "succeeded");
    const { watched, page } = await openPage(390, 844);
    await go(page, `#/e/router?run=${encodeURIComponent(runId)}`);
    await showMap(page);
    await waitCard(page, "final", "done");
    await page.waitForFunction(() => /scale\(/.test(document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? ""));
    await mapSettled(page);
    expect(await mapZoom(page), "the map's zoom").toBeGreaterThanOrEqual(FLOOR);
    expect(await smallestCardText(page)).toBeGreaterThanOrEqual(11);
    expect(await sidewaysScroll(page), "document.documentElement.scrollWidth - innerWidth").toBeLessThanOrEqual(0);

    // The router's two lanes are wider than 390 px at the floor: the panel has room to scroll sideways in its own box.
    const before = await panelReading(page);
    // Evidence (under .omega/studio-10x/s1-u3/): the panel as it opens, then scrolled to its end.
    await shoot(page, engine, "ome44-390-scroll-open", "light", watched.violations);
    expect(before.scrollWidth, `the map panel's scrollWidth over its clientWidth ${before.clientWidth} (overflow-x ${before.overflowX})`).toBeGreaterThan(before.clientWidth);

    // Scrolled to its end, the rightmost card is wholly inside the panel and the window.
    await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('[data-testid="canvas"]')!;
      panel.scrollLeft = panel.scrollWidth;
    });
    await page.waitForTimeout(100);
    const after = await panelReading(page);
    await shoot(page, engine, "ome44-390-scroll-end", "light", watched.violations);
    expect(after.scrollLeft, "the panel scrolled").toBeGreaterThan(0);
    expect(after.cardLeft, `${after.card}'s left edge inside the panel`).toBeGreaterThanOrEqual(after.panelLeft - 1);
    expect(after.cardRight, `${after.card}'s right edge inside the panel`).toBeLessThanOrEqual(after.panelRight + 1);
    expect(after.cardRight, `${after.card}'s right edge inside the window`).toBeLessThanOrEqual(after.innerWidth + 1);
    expect(await mapZoom(page), "the zoom after scrolling").toBeGreaterThanOrEqual(FLOOR);
    expect(await sidewaysScroll(page), "document.documentElement.scrollWidth - innerWidth after scrolling the panel").toBeLessThanOrEqual(0);
    await finish(watched);
  }, 90_000);
});
