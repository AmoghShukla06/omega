// the Deploy sheet's "Deployments…" opens the Deployments sheet, which lists this project's local Docker deployments from
// GET /studio/v1/deployments: name, state, revision and loopback URL, and on a stopped one "Stopped by <who> · <reason>". Opening a
// row lists its events newest first, with "by <actorDisplayName>" where the event names its actor. Under omega dev, where those
// routes are absent (404), the sheet says in one line that omega serve lists deployments. Chromium at 1440x900 and 390x844, the
// built `omega serve` and `omega dev` on the Studio fixture project. The deployment `alpha` is written before the server starts by
// the deploy code's own record writer (writeLocalRecord, which appends the audit events): two revisions, then the recorded shape
// of a stop made from Studio by a signed-in user (actor `user:dana`). No Docker is run and nothing is deployed: deterministic
// fixture evidence of the page over the real read routes, not a live deploy.

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, REPO, artifactsDir, launchEngine, omegaDevEnv, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const STOP_LINE = "Stopped by dana (signed in, via Studio or the API) · omega deploy status --local-docker shows the reason";
const DANA = "by dana (signed in, via Studio or the API)";

type Revision = { revision: number; image: string; container: string; createdAt: string; status: "live" | "replaced" | "failed"; bundleSha256: string; contentSha256: string };
type RecordModule = {
  writeLocalRecord(root: string, record: Record<string, unknown>, generation: number): void;
  readLocalRecord(root: string, name: string): { generation?: number } | undefined;
};

/** Writes `alpha` through the deploy code's record writer: revision 1 live, revision 2 live, then a stop made from Studio. */
async function seedAlpha(root: string): Promise<void> {
  const records = await import(path.join(REPO, "packages", "agent-server", "dist", "deploy", "local-record.js")) as RecordModule;
  const revision = (n: number, status: Revision["status"], createdAt: string): Revision =>
    ({ revision: n, image: `omega-deploy-alpha:r${n}`, container: `omega-deploy-alpha-r${n}`, createdAt, status, bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) });
  const write = (record: Record<string, unknown>) => {
    const generation = records.readLocalRecord(root, "alpha")?.generation ?? 0;
    records.writeLocalRecord(root, { schema: "omega-local-deployment/1", name: "alpha", prefix: "omega-deploy", port: 18761, volume: "omega-deploy-alpha-data", studio: true, ...record }, generation);
  };
  write({ current: 1, revisions: [revision(1, "live", "2026-11-29T09:00:00.000Z")] });
  const both = [revision(1, "replaced", "2026-11-29T09:00:00.000Z"), revision(2, "live", "2026-11-29T10:00:00.000Z")];
  write({ current: 2, revisions: both });
  write({ current: 2, revisions: both, stopped: { at: "2026-11-29T11:00:00.000Z", by: "user:dana", reason: "maintenance window 77", cancelInFlight: false } });
}

/** Opens the Deploy sheet (the header's button, or the ☰ menu's item on a phone), then its Deployments… */
async function openDeployments(page: Page, phone: boolean): Promise<void> {
  if (phone) {
    await page.locator('[data-testid="header-menu"]').click();
    await page.locator('[data-testid="header-menu-deploy"]').click();
  } else {
    await page.locator('[data-testid="header-deploy"]').click();
  }
  await page.locator('[role="dialog"][aria-labelledby="deploy-title"]').waitFor();
  const entry = page.locator('[data-testid="deploy-deployments"]');
  expect(await entry.textContent()).toBe("Deployments…");
  await entry.click();
  const sheet = page.locator('[data-testid="deployments-sheet"]');
  await sheet.waitFor();
  expect(await page.locator("#deployments-title").textContent()).toBe("Deployments");
}

/** The open Deployments sheet fits the page's width. */
async function fits(page: Page, width: number): Promise<void> {
  const box = await page.locator('[data-testid="deployments-sheet"]').boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width + 0.5);
}

describe("the Deployments sheet under omega serve", () => {
  let serve: ChildProcess | undefined;
  let url = "";
  let token = "";
  let ws: Awaited<ReturnType<typeof workspace>>;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("deployments-sheet-serve");
    await seedAlpha(ws.project);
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
    token = readFileSync(tokenFile, "utf8").trim();
    browser = await launchEngine("chromium", ws.env);
  }, 180_000);

  afterAll(async () => {
    if (serve?.pid !== undefined) serve.kill("SIGTERM");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("the read route lists alpha as stopped (the server half the page shows)", async () => {
    const response = await fetch(`${url}/studio/v1/deployments`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const list = await response.json() as Array<{ name: string; status: string }>;
    expect(list.map((item) => [item.name, item.status])).toEqual([["alpha", "stopped"]]);
  });

  for (const viewport of VIEWPORTS) {
    const phone = viewport.width < 600;
    it(`lists alpha, its stop and its events newest first at ${viewport.width}x${viewport.height}`, async () => {
      const watched = await watchedContext(browser, { viewport, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
      try {
        const page = await watched.context.newPage();
        await page.goto(`${url}/#t=${token}`);
        await page.waitForSelector('[data-testid="header"]');
        await openDeployments(page, phone);
        const row = page.locator('[data-testid="deployment-row"][data-name="alpha"]');
        await row.waitFor();
        expect(await row.locator('[data-testid="deployment-name"]').textContent()).toBe("alpha");
        expect(await row.locator('[data-testid="deployment-state"]').textContent()).toBe("Stopped");
        expect(await row.locator('[data-testid="deployment-revision"]').textContent()).toBe("Revision 2");
        const link = row.locator('[data-testid="deployment-url"]');
        expect(await link.evaluate((node) => node.tagName)).toBe("A");
        expect(await link.textContent()).toBe("http://127.0.0.1:18761");
        expect(await link.getAttribute("href")).toBe("http://127.0.0.1:18761");
        const stopped = row.locator('[data-testid="deployment-stopped"]');
        await stopped.waitFor();
        expect(await stopped.textContent()).toBe(STOP_LINE);
        expect(await stopped.isVisible()).toBe(true);
        await fits(page, viewport.width);
        await row.locator('[data-testid="deployment-open"]').click();
        const events = page.locator('[data-testid="deployment-events"]');
        await events.waitFor();
        expect(await events.evaluate((node) => node.tagName)).toBe("OL");
        const items = events.locator('[data-testid="deployment-event"]');
        expect(await items.locator('[data-testid="deployment-event-kind"]').allTextContents())
          .toEqual(["deployment.stopped", "deployment.revision_live", "deployment.revision_live"]);
        expect(await items.locator('[data-testid="deployment-event-message"]').allTextContents())
          .toEqual(["Deployment stopped at revision 2.", "Revision 2 went live after revision 1.", "Revision 1 went live."]);
        // The writer stamps each event with the time it was written: the page shows the times the events route answers, in its order.
        const answered = await (await fetch(`${url}/studio/v1/deployments/alpha/events`, { headers: { authorization: `Bearer ${token}` } })).json() as { events: Array<{ at: string }> };
        expect(await items.locator("time").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("datetime")))).toEqual(answered.events.map((event) => event.at));
        expect(await items.nth(0).locator('[data-testid="deployment-event-by"]').textContent()).toBe(DANA);
        expect(await items.nth(1).locator('[data-testid="deployment-event-by"]').count()).toBe(0);
        expect(await items.nth(2).locator('[data-testid="deployment-event-by"]').count()).toBe(0);
        await fits(page, viewport.width);
        await page.screenshot({ path: path.join(artifactsDir(), `deployments-serve-${viewport.width}x${viewport.height}.png`) });
        expect(watched.errors).toEqual([]);
        expect(watched.violations).toEqual([]);
        expect(watched.elsewhere).toEqual([]);
      } finally { await watched.context.close(); }
    }, 120_000);
  }
});

describe("the Deployments sheet under omega dev", () => {
  let dev: DevServer;
  let ws: Awaited<ReturnType<typeof workspace>>;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("deployments-sheet-dev");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 180_000);

  afterAll(async () => {
    dev?.child.kill("SIGTERM");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  for (const viewport of VIEWPORTS) {
    const phone = viewport.width < 600;
    it(`says in one line that omega serve lists deployments at ${viewport.width}x${viewport.height}`, async () => {
      const watched = await watchedContext(browser, { viewport, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
      try {
        const page = await watched.context.newPage();
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="header"]');
        await openDeployments(page, phone);
        const line = page.locator('[data-testid="deployments-serve-only"]');
        await line.waitFor();
        expect(await line.textContent()).toBe("Deployments are listed by omega serve.");
        expect(await page.locator('[data-testid="deployment-row"]').count()).toBe(0);
        await fits(page, viewport.width);
        await page.screenshot({ path: path.join(artifactsDir(), `deployments-dev-${viewport.width}x${viewport.height}.png`) });
        expect(watched.errors).toEqual([]);
        expect(watched.violations).toEqual([]);
        expect(watched.elsewhere).toEqual([]);
      } finally { await watched.context.close(); }
    }, 120_000);
  }
});
