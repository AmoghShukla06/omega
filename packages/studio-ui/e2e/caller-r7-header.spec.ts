// The deployment's controls live in the header, not in the caller's identity popover, and each is reachable exactly once at every
// width. Behind omega serve, as the viewer (Deploy and Stop are operator-only, so both are refused): on a wide screen the header
// draws Deploy, "Stop or resume" beside it and Schedules; each refused one is off with the not-allowed cursor and its reason in words
// on the line under it, in one small column that stays inside the header's height. Below 900 px (below 1200 px on Home with a refused
// one, whose reasons need the room) the header's own buttons leave the row and the ☰ menu's "Deployment" items stand in for them;
// wider, the ☰ menu has no Deployment group. Browser
// evidence for what src/app/header-deployment-menu.test.tsx checks in jsdom against the stylesheet as written. Chromium, the built
// `omega serve` running the Studio fixture project with a policy file that names the viewer; deterministic (keyless function
// models, nothing is run or deployed).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const VIEWER_KEY = "sk-vera-0004";
const POLICY = `
const users = {
  "Bearer ${VIEWER_KEY}": { kind: "user", id: "u_vera", attributes: { name: "Vera Viewer", role: "viewer" } }
};
export const auth = {
  authenticate: ({ headers }) => (typeof headers.authorization === "string" ? users[headers.authorization] : undefined),
  auth: {
    "*": (request) => {
      if (["read", "search", "stream"].includes(request.action)) return { allow: true };
      return { allow: false, status: 403, reason: "Viewers can look but not change anything. Ask a project editor." };
    }
  }
};
`;

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("caller-r7-header");
  const manifestFile = path.join(ws.project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  writeFileSync(path.join(ws.project, "auth.mjs"), POLICY);
  const tokenFile = path.join(ws.dir, "serve-token");
  serve = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") }), stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  serve.stderr!.on("data", (chunk) => { out += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    serve!.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) { url = found[1]!; resolve(); } });
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
  });
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

/** Signs the viewer in through the link's fragment and waits for Home with its header settled (Schedules shows once listed). */
async function signIn(page: Page): Promise<void> {
  await page.goto(`${url}/#t=${VIEWER_KEY}`);
  await page.waitForSelector('[data-testid="caller-chip"]');
  await page.waitForSelector('[data-testid="header"] .header-schedules', { state: "attached" });
}

/** Each deployment action's ways in that a person can see: the header's own button, and the ☰ menu's item (opened to look). */
async function waysIn(page: Page) {
  const shown = async (selector: string) => {
    const found = page.locator(selector);
    return await found.count() > 0 && await found.first().isVisible();
  };
  const header = { deploy: await shown('[data-testid="header-deploy"]'), schedules: await shown('[data-testid="header"] .header-schedules'), stop: await shown('[data-testid="header-stop"]') };
  let menu = { deploy: false, schedules: false, stop: false, group: false };
  if (await shown('[data-testid="header-menu"]')) {
    await page.locator('[data-testid="header-menu"]').click();
    await page.waitForSelector('[data-testid="header-menu"][aria-expanded="true"]');
    menu = {
      deploy: await shown('[data-testid="header-menu-deploy"]'), schedules: await shown('[data-testid="header-menu-schedules"]'),
      stop: await shown('[data-testid="header-menu-stop"]'), group: await shown('[data-testid="header-menu-deployment"]')
    };
    await page.keyboard.press("Escape");
  }
  return { header, menu };
}

describe("the header's deployment controls, for a viewer behind omega serve", () => {
  it("at 1440 x 900, Deploy and Stop or resume are off with their reasons on the line under each, inside the header, and the ☰ menu has no Deployment group", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await signIn(page);
      const column = await page.evaluate(() => {
        const header = document.querySelector<HTMLElement>('[data-testid="header"]')!.getBoundingClientRect();
        return {
          headerTop: header.top, headerBottom: header.bottom,
          acts: [...document.querySelectorAll<HTMLElement>('[data-testid="header"] .header-act')].map((act) => {
            const button = act.querySelector<HTMLButtonElement>("button")!;
            const note = act.querySelector<HTMLElement>(".refused-note");
            const buttonBox = button.getBoundingClientRect();
            const noteBox = note?.getBoundingClientRect();
            return {
              button: button.getAttribute("data-testid"), words: button.textContent, disabled: button.disabled, title: button.title,
              cursor: getComputedStyle(button).cursor, note: note?.textContent ?? null,
              buttonTop: buttonBox.top, buttonBottom: buttonBox.bottom, noteTop: noteBox?.top ?? null, noteBottom: noteBox?.bottom ?? null
            };
          })
        };
      });
      expect(column.acts.map((act) => [act.button, act.words, act.note])).toEqual([
        ["header-deploy", "Deploy", "Only the server operator can deploy"],
        ["header-stop", "Stop or resume", "Only the server operator can stop this server"]
      ]);
      for (const act of column.acts) {
        expect(act.disabled, `${act.button} is off`).toBe(true);
        expect(act.title, `${act.button} keeps its reason as a title too`).toBe(act.note);
        expect(act.cursor, `${act.button} shows the not-allowed cursor, never the busy one`).toBe("not-allowed");
        expect(act.noteTop!, `${act.button}'s reason starts on the line under it`).toBeGreaterThanOrEqual(act.buttonBottom - 1);
        expect(act.buttonTop, `${act.button} starts inside the header`).toBeGreaterThanOrEqual(column.headerTop - 0.5);
        expect(act.noteBottom!, `${act.button}'s reason ends inside the header`).toBeLessThanOrEqual(column.headerBottom + 0.5);
      }
      expect(await page.locator('[data-testid="header"] .header-schedules').isVisible(), "Schedules stands in the header").toBe(true);
      const ways = await waysIn(page);
      expect(ways.menu.group, "no ☰ Deployment group on a wide screen").toBe(false);
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 90_000);

  for (const width of [1440, 1200, 1199, 900, 899, 600, 599, 390] as const) {
    it(`at ${width} px, Deploy, Schedules and Stop or resume are each reachable exactly once: the header's button or the ☰ menu's item`, async () => {
      const phone = width < 600;
      // On Home with refused controls (their reasons in words beside them), below 1200 px the header's own buttons leave the row
      // for the ☰ menu's Deployment items (below 900 px on every page).
      const narrow = width < 1200;
      const watched = await watchedContext(browser, { viewport: { width, height: 844 }, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await signIn(page);
        const ways = await waysIn(page);
        console.log("DEPLOYMENT-WAYS", width, JSON.stringify(ways));
        for (const action of ["deploy", "schedules", "stop"] as const) {
          expect([ways.header[action], ways.menu[action]].filter(Boolean).length, `${action} at ${width} px: ${JSON.stringify(ways)}`).toBe(1);
          expect(ways.menu[action], `${action} is the ☰ menu's item exactly below 1200 px`).toBe(narrow);
        }
        expect(ways.menu.group, "the ☰ Deployment group shows exactly below 1200 px").toBe(narrow);
        // With the caller chip in the row too, the header never widens the page.
        const scroll = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
        expect(scroll[0], `scrollWidth at ${width} px`).toBeLessThanOrEqual(scroll[1]!);
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});
