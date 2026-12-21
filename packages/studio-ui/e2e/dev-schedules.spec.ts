// under the built omega dev, Studio's header offers Schedules and its sheet lists a cron that omega dev fires.
// omega dev serves the cron routes and fires its crons (docs/public-docs/deploy/crons.md; packages/cli/src/dev/
// dev-cron-started-by.test.ts), so the page it serves shows them as omega serve's does. Chromium, keyless, loopback only,
// the Studio fixture project: a cron made over the dev server's API ("* * * * *", the `router` entry) fires once, then at
// 1440 x 900 the header's Schedules button and at 390 x 844 the ☰ menu's Schedules item each open the sheet with that cron,
// its schedule and its last run. Browser evidence on this machine, not a deployment.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import {
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
  type WatchedContext,
} from "./harness.js";

const SIZES = [
  { name: "1440", width: 1440, height: 900 },
  { name: "390", width: 390, height: 844 },
] as const;
const EVERY_MINUTE = "* * * * *";

interface Cron {
  readonly id: string;
  readonly schedule: string;
  readonly lastRunId: string | null;
}

function clean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

/** Opens the Schedules sheet the way a person does at this width: the header's button, or the ☰ menu's Deployment item on a phone. */
async function openSchedules(page: Page, phone: boolean): Promise<void> {
  const button = page.locator('[data-testid="header"] .header-schedules');
  if (phone) {
    expect(
      await button.isVisible(),
      "on a phone the header's Schedules leaves the row for the ☰ menu",
    ).toBe(false);
    await page.locator('[data-testid="header-menu"]').click();
    const item = page.locator('[data-testid="header-menu-schedules"]');
    await item.waitFor();
    expect((await item.textContent())?.trim()).toBe("Schedules");
    await item.click();
  } else {
    await button.waitFor();
    expect(await button.isVisible(), "the header shows Schedules under omega dev").toBe(true);
    await button.click();
  }
}

describe("Schedules under omega dev lists the crons omega dev fires (Chromium, built omega dev)", () => {
  let browser: Browser;
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let fired: Cron;

  beforeAll(async () => {
    ws = await workspace("dev-schedules");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    const made = await dev.api<Cron>("/studio/v1/crons", {
      schedule: EVERY_MINUTE,
      timezone: "UTC",
      entry: "router",
      input: { question: "Where is my order?" },
    });
    // The dev server's own cron loop fires it at the next minute: no clock is set, and nothing but the schedule starts the run.
    const deadline = Date.now() + 90_000;
    for (;;) {
      const read = await dev.api<Cron>(`/studio/v1/crons/${made.id}`);
      if (typeof read.lastRunId === "string") {
        fired = read;
        break;
      }
      if (Date.now() > deadline)
        throw new Error(`omega dev did not fire the cron within 90 s: ${JSON.stringify(read)}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }, 180_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  for (const size of SIZES) {
    it(`at ${size.width} x ${size.height}: Schedules is offered and its sheet lists the cron omega dev fired, with its last run`, async () => {
      const phone = size.width < 600;
      const watched = await watchedContext(browser, {
        viewport: { width: size.width, height: size.height },
        reducedMotion: "reduce",
        ...(phone ? { hasTouch: true, isMobile: true } : {}),
      });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(20_000);
      try {
        await page.goto(dev.link);
        await page.locator('[data-testid="studio"][data-gate="ready"]').waitFor();
        await openSchedules(page, phone);
        const sheet = page.getByRole("dialog", { name: "Schedules", exact: true });
        const row = sheet.locator(`li[data-cron-id="${fired.id}"]`);
        await row.waitFor();
        expect(
          (await row.locator("code").first().textContent())?.trim(),
          "the cron's schedule",
        ).toBe(EVERY_MINUTE);
        expect(
          await row.locator("dt", { hasText: "Last run" }).count(),
          "the firing's run is named",
        ).toBe(1);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
          "no sideways scroll",
        ).toBe(true);
        clean(watched);
      } finally {
        await watched.context.close();
      }
    }, 90_000);
  }
});
