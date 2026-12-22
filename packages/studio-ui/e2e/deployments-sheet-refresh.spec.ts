// walk-lead's depui grade (deployment step 10): under a real omega serve that a deploy stamped (OMEGA_DEPLOY_NAME walk,
// OMEGA_DEPLOY_REVISION 3), the Deploy sheet names the deployment and live revision it is served by, its "Reading deployment
// target." line goes once the page has read the server, and the Deployments sheet's Refresh reads the rows again: a record is live,
// then a stop is written to its record while the sheet is open, and Refresh shows it stopped, by the deployment token. Chromium at
// 1440x900 and 390x844, the built omega serve on the Studio fixture project; the record is written by the deploy code's own
// writer (writeLocalRecord). No Docker is run and nothing is deployed: deterministic fixture evidence of the page over the real
// read routes, not a live deploy.

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, REPO, artifactsDir, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";
import { fakeDocker } from "./fake-docker.js";

const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const STOP_LINE = "Stopped by the deployment token (Studio or the API) · omega deploy status --local-docker shows the reason";

type Revision = { revision: number; image: string; container: string; createdAt: string; status: "live" | "replaced" | "failed"; bundleSha256: string; contentSha256: string };
type RecordModule = {
  writeLocalRecord(root: string, record: Record<string, unknown>, generation: number): void;
  readLocalRecord(root: string, name: string): { generation?: number } | undefined;
};

const revision = (n: number, createdAt: string): Revision =>
  ({ revision: n, image: `omega-deploy-walk:r${n}`, container: `omega-deploy-walk-r${n}`, createdAt, status: "live", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) });

/** Writes the record `name` through the deploy code's record writer: revision 3 live, and with `stopped`, a stop the deployment token made. */
async function writeWalk(root: string, name: string, stopped: boolean): Promise<void> {
  const records = await import(path.join(REPO, "packages", "agent-server", "dist", "deploy", "local-record.js")) as RecordModule;
  const generation = records.readLocalRecord(root, name)?.generation ?? 0;
  records.writeLocalRecord(root, { schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port: 18763, volume: "omega-deploy-walk-data", studio: true,
    current: 3, revisions: [revision(3, "2026-11-29T09:00:00.000Z")],
    ...(stopped ? { stopped: { at: "2026-11-29T12:00:00.000Z", by: "token", reason: "maintenance window 88", cancelInFlight: false } } : {}) }, generation);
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

describe("the Deploy and Deployments sheets under a stamped omega serve", () => {
  let serve: ChildProcess | undefined;
  let url = "";
  let token = "";
  let ws: Awaited<ReturnType<typeof workspace>>;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("deployments-sheet-refresh");
    for (const viewport of VIEWPORTS) await writeWalk(ws.project, `walk-${viewport.width}`, false);
    const tokenFile = path.join(ws.dir, "serve-token");
    serve = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
      cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox"), OMEGA_DEPLOY_NAME: "walk", OMEGA_DEPLOY_REVISION: "3",
        // omega serve asks Docker whether a live record's container runs: a fake answers running, so the live rows read live.
        OMEGA_DOCKER_BIN: fakeDocker(ws.dir).binary }),
      stdio: ["ignore", "pipe", "pipe"]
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

  for (const viewport of VIEWPORTS) {
    const phone = viewport.width < 600;
    it(`names the served deployment, drops the target line, and refreshes the rows at ${viewport.width}x${viewport.height}`, async () => {
      const name = `walk-${viewport.width}`;
      const watched = await watchedContext(browser, { viewport, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
      try {
        const page = await watched.context.newPage();
        await page.goto(`${url}/#t=${token}`);
        await page.waitForSelector('[data-testid="header"]');
        await openDeployments(page, phone);
        const deploy = page.locator('[role="dialog"][aria-labelledby="deploy-title"]');
        expect(await deploy.locator('[data-testid="served-deployment"]').textContent()).toBe("This page is served by the walk deployment, revision 3.");
        expect(await deploy.textContent()).not.toContain("Reading deployment target.");
        const row = page.locator(`[data-testid="deployment-row"][data-name="${name}"]`);
        await row.waitFor();
        expect(await row.locator('[data-testid="deployment-state"]').textContent()).toBe("Live");
        expect(await row.locator('[data-testid="deployment-stopped"]').count()).toBe(0);
        await writeWalk(ws.project, name, true);
        const refresh = page.locator('[data-testid="deployments-refresh"]');
        expect(await refresh.textContent()).toBe("Refresh");
        expect(await refresh.isVisible()).toBe(true);
        await refresh.click();
        await page.waitForFunction((row) => document.querySelector(`[data-testid="deployment-row"][data-name="${row}"] [data-testid="deployment-state"]`)?.textContent === "Stopped", name);
        const stopped = row.locator('[data-testid="deployment-stopped"]');
        await stopped.waitFor();
        expect(await stopped.textContent()).toBe(STOP_LINE);
        await fits(page, viewport.width);
        await page.screenshot({ path: path.join(artifactsDir(), `deployments-refresh-${viewport.width}x${viewport.height}.png`) });
        expect(watched.errors).toEqual([]);
        expect(watched.violations).toEqual([]);
        expect(watched.elsewhere).toEqual([]);
      } finally { await watched.context.close(); }
    }, 120_000);
  }
});
