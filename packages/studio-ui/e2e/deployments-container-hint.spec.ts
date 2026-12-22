// walk depui3 step 8: under a real omega serve for a project, a local deployment the record shows live whose container
// Docker says is gone (no such container) or not running (exited) reads "Status unknown" with "The container is not running;
// redeploy to start it again" in serve's Deploy sheet and in the Deployments sheet. One whose Docker daemon does not answer reads
// "Status unknown" with no hint. Chromium at 1440x900 and 390x844, the built omega serve on the Studio fixture project, the records
// written by the deploy code's own writer (writeLocalRecord), and a FAKE docker at the process boundary (OMEGA_DOCKER_BIN,
// e2e/fake-docker.ts). No real Docker is run and nothing is deployed: deterministic fixture evidence over the real read routes.

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { CLI, REPO, artifactsDir, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";
import { fakeDocker, type FakeDocker } from "./fake-docker.js";

const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const HINT = "The container is not running; redeploy to start it again";
const NAMES = ["dark", "exited", "gone"] as const;
const ANSWERS = { "omega-deploy-gone-r1": "gone", "omega-deploy-exited-r1": "exited", "omega-deploy-dark-r1": "dark" } as const;

type RecordModule = { writeLocalRecord(root: string, record: Record<string, unknown>, generation: number): void };

/** Writes the live record `name` (revision 1, container omega-deploy-<name>-r1) through the deploy code's record writer. */
async function writeLive(root: string, name: string, port: number): Promise<void> {
  const records = await import(path.join(REPO, "packages", "agent-server", "dist", "deploy", "local-record.js")) as RecordModule;
  records.writeLocalRecord(root, { schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port, volume: `omega-deploy-${name}-data`, studio: true, current: 1,
    revisions: [{ revision: 1, image: `omega-deploy-${name}:r1`, container: `omega-deploy-${name}-r1`, createdAt: "2026-11-29T09:00:00.000Z", status: "live",
      bundleSha256: "1".repeat(64), contentSha256: "c".repeat(64) }] }, 0);
}

/** Opens the Deploy sheet (the header's button, or the ☰ menu's item on a phone). */
async function openDeploy(page: Page, phone: boolean): Promise<Locator> {
  if (phone) {
    await page.locator('[data-testid="header-menu"]').click();
    await page.locator('[data-testid="header-menu-deploy"]').click();
  } else {
    await page.locator('[data-testid="header-deploy"]').click();
  }
  const dialog = page.locator('[role="dialog"][aria-labelledby="deploy-title"]');
  await dialog.waitFor();
  return dialog;
}

/** Each row's state words and hint (null without one), by name. */
async function rowsOf(scope: Locator, rowTestId: string): Promise<Record<string, [string | null, string | null]>> {
  const rows = scope.locator(`[data-testid="${rowTestId}"]`);
  await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(NAMES.length);
  const read: Record<string, [string | null, string | null]> = {};
  for (const row of await rows.all()) {
    const hint = row.locator('[data-testid="deployment-container-hint"]');
    read[(await row.getAttribute("data-name"))!] = [await row.locator('[data-testid="deployment-state"]').textContent(), await hint.count() === 0 ? null : await hint.textContent()];
  }
  return read;
}

const EXPECTED = { dark: ["Status unknown", null], exited: ["Status unknown", HINT], gone: ["Status unknown", HINT] };

describe("a local deployment whose container is gone, under omega serve", () => {
  let serve: ChildProcess | undefined;
  let url = "";
  let token = "";
  let ws: Awaited<ReturnType<typeof workspace>>;
  let docker: FakeDocker;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("deployments-container-hint");
    for (const [index, name] of NAMES.entries()) await writeLive(ws.project, name, 18_830 + index);
    docker = fakeDocker(ws.dir, ANSWERS);
    const tokenFile = path.join(ws.dir, "serve-token");
    serve = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
      cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox"), OMEGA_DOCKER_BIN: docker.binary }), stdio: ["ignore", "pipe", "pipe"]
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

  it("answers unknown for all three, with container gone on gone and exited only, from one container inspect per record", async () => {
    const response = await fetch(`${url}/studio/v1/deployments`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const list = await response.json() as Array<Record<string, unknown>>;
    expect(list.map((item) => [item.name, item.status, item.container])).toEqual([["dark", "unknown", undefined], ["exited", "unknown", "gone"], ["gone", "unknown", "gone"]]);
    const calls = docker.calls();
    expect(calls.length).toBeGreaterThanOrEqual(NAMES.length);
    for (const argv of calls) expect(argv.slice(0, 4)).toEqual(["container", "inspect", "--format", "{{.State.Status}}"]);
  });

  for (const viewport of VIEWPORTS) {
    const phone = viewport.width < 600;
    it(`shows the hint on the gone and exited rows only, and Status unknown on all three, at ${viewport.width}x${viewport.height}`, async () => {
      const watched = await watchedContext(browser, { viewport, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
      try {
        const page = await watched.context.newPage();
        await page.goto(`${url}/#t=${token}`);
        await page.waitForSelector('[data-testid="header"]');
        const dialog = await openDeploy(page, phone);
        expect(await rowsOf(dialog.locator('[data-testid="deploy-local-deployments"]'), "deploy-local-deployment-row")).toEqual(EXPECTED);
        await page.screenshot({ path: path.join(artifactsDir(), `deployments-container-hint-deploy-${viewport.width}x${viewport.height}.png`) });

        const entry = dialog.locator('[data-testid="deploy-deployments"]');
        await entry.scrollIntoViewIfNeeded();
        await entry.click();
        const sheet = page.locator('[data-testid="deployments-sheet"]');
        await sheet.waitFor();
        expect(await rowsOf(sheet, "deployment-row")).toEqual(EXPECTED);
        const box = await sheet.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 0.5);
        for (const name of ["gone", "exited"]) {
          const hint = sheet.locator(`[data-testid="deployment-row"][data-name="${name}"] [data-testid="deployment-container-hint"]`);
          const hintBox = await hint.boundingBox();
          expect(hintBox, name).not.toBeNull();
          expect(hintBox!.x + hintBox!.width, name).toBeLessThanOrEqual(viewport.width + 0.5);
        }
        await page.screenshot({ path: path.join(artifactsDir(), `deployments-container-hint-sheet-${viewport.width}x${viewport.height}.png`) });
        expect(watched.errors).toEqual([]);
        expect(watched.violations).toEqual([]);
        expect(watched.elsewhere).toEqual([]);
      } finally { await watched.context.close(); }
    }, 120_000);
  }
});
