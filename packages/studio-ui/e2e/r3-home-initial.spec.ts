// r3: the first route (Home, the agents list at #/) requests no JS or CSS beyond the build's "initial" files
// (build/budgets.mjs initialFiles, recorded in asset-manifest.json) from a cold load to the moment it is ready and the page
// has been idle for a moment. Chromium, the built omega dev on a copy of the Studio fixture.
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  launchEngine,
  REPO,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r3-home-initial");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await dev?.exited;
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it("a cold load of Home requests only the initial JS and CSS", async () => {
  const manifest = JSON.parse(
    await readFile(path.join(REPO, "packages/studio-ui/dist/app/asset-manifest.json"), "utf8"),
  ) as {
    files: Array<{ name: string; initial: boolean }>;
  };
  const initial = new Set(manifest.files.filter((file) => file.initial).map((file) => file.name));
  const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
  const page = await watched.context.newPage();
  const requested = new Set<string>();
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/^\/assets\/[\w-]+\.(js|css)$/.test(pathname))
      requested.add(pathname.slice("/assets/".length));
  });
  try {
    await page.goto(dev.link);
    await page.waitForSelector(HOME_READY, { timeout: 30_000 });
    // The page holds its event stream open, so the network is not idle: a fixed settle after ready.
    await page.waitForTimeout(2_000);
    const beyond = [...requested].filter((name) => !initial.has(name)).sort();
    expect(beyond, "JS and CSS Home requested outside the initial files").toEqual([]);
    expect(
      [...initial]
        .filter((name) => name.endsWith(".js") || name.endsWith(".css"))
        .every((name) => requested.has(name)),
      "every initial file is requested",
    ).toBe(true);
  } finally {
    await watched.context.close();
  }
}, 90_000);
