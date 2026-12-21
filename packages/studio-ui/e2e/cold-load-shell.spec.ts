import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Locator } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  launchEngine,
  REPO,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";

const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];
const themes = [
  { system: "light", saved: null, expected: "light" },
  { system: "dark", saved: null, expected: "dark" },
  { system: "dark", saved: "light", expected: "light" },
  { system: "light", saved: "dark", expected: "dark" },
] as const;
const palette = {
  light: { header: "rgb(255, 255, 255)", body: "rgb(247, 247, 250)" },
  dark: { header: "rgb(23, 22, 30)", body: "rgb(15, 14, 20)" },
};

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("cold-load-shell");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await dev?.exited;
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

function measureHeader(header: Locator) {
  return header.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const { backgroundColor } = getComputedStyle(element);
    return { x, y, width, height, backgroundColor };
  });
}

it("the built index.html carries the shell and its status ahead of the entry script", async () => {
  const html = await readFile(path.join(REPO, "packages/studio-ui/dist/app/index.html"), "utf8");
  const shell = html.indexOf(
    '<div id="root"><div class="studio-boot"><header class="header" aria-hidden="true"><span class="brand">Omega Studio</span></header><p role="status"></p>',
  );
  expect(shell, "shell inside #root in the built page").toBeGreaterThan(0);
  // The module script is deferred, so it runs after the parser has painted #root.
  expect(html).toMatch(
    /<script id="studio-module" type="module" src="\/assets\/main-[\w-]+\.js" nonce="__OMEGA_STUDIO_CSP_NONCE__"(?: data-[a-z][a-z0-9-]*="[\w.-]+")*><\/script>/,
  );
  expect(html).not.toMatch(/<script(?![^>]*type="module")[^>]*src=/);
});

describe.each(viewports)("cold-load shell in Chromium at $width × $height", (viewport) => {
  it.each(themes)(
    "paints $expected with system $system and saved theme $saved",
    async ({ system, saved, expected }) => {
      const watched = await watchedContext(browser, { viewport, colorScheme: system });
      const page = await watched.context.newPage();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entryRequested = false;
      try {
        if (saved !== null)
          await page.addInitScript(
            (theme) => localStorage.setItem("omega-studio-theme", theme),
            saved,
          );
        await page.route(
          (url) => url.origin === dev.url && /^\/assets\/main-[\w-]+\.js$/.test(url.pathname),
          async (route) => {
            entryRequested = true;
            await held;
            await route.continue();
          },
        );
        // The deferred module gates DOMContentLoaded, so wait for the response instead.
        await page.goto(dev.link, { waitUntil: "commit" });
        await expect.poll(() => entryRequested, { timeout: 10_000 }).toBe(true);

        const status = page.getByRole("status").filter({ hasText: /^Loading Studio…$/ });
        const shell = page.locator("#root > .studio-boot");
        await status.waitFor({ state: "visible", timeout: 5_000 });
        // Sample once the page's stylesheet applies (the entry module stays held).
        await page.waitForFunction(
          () =>
            [...document.styleSheets].some(
              (sheet) =>
                /\/assets\/main-[\w-]+\.css$/.test(sheet.href ?? "") &&
                getComputedStyle(document.body).backgroundColor !== "rgba(0, 0, 0, 0)",
            ),
          undefined,
          { timeout: 10_000 },
        );
        expect(await page.locator("body").innerText()).toContain("Loading Studio…");
        expect(await shell.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(
          palette[expected].body,
        );
        const before = await measureHeader(shell.locator("header"));
        expect(before).toEqual({
          x: 0,
          y: 0,
          width: viewport.width,
          height: 48,
          backgroundColor: palette[expected].header,
        });

        release();
        await page.locator(S.entriesHome).waitFor();
        await page.locator(S.entryRow("tree")).waitFor();
        await status.waitFor({ state: "detached" });
        expect(await shell.count()).toBe(0);
        expect(await measureHeader(page.locator(S.header))).toEqual(before);
        expect(watched.errors, "page errors").toEqual([]);
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
      } finally {
        release();
        await page.unrouteAll({ behavior: "wait" });
        await watched.context.close();
      }
    },
    30_000,
  );
});
