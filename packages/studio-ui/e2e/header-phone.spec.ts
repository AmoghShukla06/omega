// The header behind omega serve with a signed-in caller (the caller chip shows): on a phone (390 px) it is one row, Deploy, Schedules
// and Stop or resume leave it for the ☰ menu's "Deployment" items (never the caller chip's popover), and on a wide screen Deploy and
// Schedules stay top-level header controls, with Stop or resume beside a Deploy the server refuses. Chromium, the built `omega serve` running the Studio
// fixture project with a policy file that names the caller; deterministic (keyless function models).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const POLICY = `
export const auth = {
  authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-walk-user'] === 'string' ? headers['x-walk-user'] : 'operator' }),
  auth: {}
};
`;

/** The visible controls of the header, each with its top offset, height and name. */
const headerControls = (page: Page) => page.evaluate(() => {
  const header = document.querySelector<HTMLElement>('[data-testid="header"]')!;
  const controls = [...header.querySelectorAll<HTMLElement>('button, a[href], select, input, [role="button"]')].filter((item) => {
    if (item.closest("[hidden], [inert]") !== null) return false;
    const box = item.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(item).display !== "none" && getComputedStyle(item).visibility !== "hidden";
  });
  return {
    height: header.getBoundingClientRect().height,
    controls: controls.map((item) => { const box = item.getBoundingClientRect(); return { name: item.getAttribute("data-testid") ?? item.className ?? item.tagName, top: box.top, height: box.height, left: box.left, right: box.right }; })
  };
});

let serve: ChildProcess | undefined;
let url = "";
let token = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("header-phone");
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
  token = readFileSync(tokenFile, "utf8").trim();
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

async function open(width: number, height: number, entry?: string, user?: string) {
  const watched = await watchedContext(browser, { viewport: { width, height }, ...(user === undefined ? {} : { extraHTTPHeaders: { "x-walk-user": user } }) });
  const page = await watched.context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(`${url}/#t=${token}`);
  await page.waitForSelector(S.entriesHome);
  if (entry !== undefined) await page.locator(S.entryRow(entry)).click();
  await page.waitForSelector('[data-testid="caller-chip"]');
  await page.waitForTimeout(500);
  return { watched, page };
}

describe("the header behind omega serve", () => {
  for (const [where, entry, user] of [["Home", undefined, undefined], ["an agent", "support", undefined], ["Home with a long caller name", undefined, "a-reviewer-with-a-very-long-sign-in-name"], ["an agent with a long caller name", "support", "a-reviewer-with-a-very-long-sign-in-name"]] as const) {
    it(`on a phone (390 px), ${where} is one header row: every visible control shares one top offset and none covers another`, async () => {
      const { watched, page } = await open(390, 844, entry, user);
      try {
        const { height, controls } = await headerControls(page);
        console.log("HEADER390", where, JSON.stringify({ height, controls }));
        expect(controls.length).toBeGreaterThan(2);
        const tops = controls.map((control) => control.top);
        expect(Math.max(...tops) - Math.min(...tops), `control tops ${JSON.stringify(controls)}`).toBeLessThanOrEqual(2);
        const ordered = [...controls].sort((a, b) => a.left - b.left);
        for (let at = 1; at < ordered.length; at += 1) expect(ordered[at]!.left, `${ordered[at]!.name} starts after ${ordered[at - 1]!.name} ends`).toBeGreaterThanOrEqual(ordered[at - 1]!.right - 0.5);
        expect(Math.max(...controls.map((control) => control.right))).toBeLessThanOrEqual(390);
        // One row: the header is as tall as one 44 px row and its padding, not two.
        expect(height, "header height is one row").toBeLessThanOrEqual(Math.max(...controls.map((control) => control.height)) + 12);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      } finally { await watched.context.close(); }
    }, 60_000);
  }

  // The fixture project's name ("studio-fixture") is 14 characters: at 390 px on Home it shows whole beside the chip.
  for (const [where, entry] of [["Home", undefined]] as const) {
    it(`on a phone (390 px), ${where} shows the project's whole name in its crumb, the name in its title, on one header row`, async () => {
      const name = (JSON.parse(readFileSync(path.join(ws.project, "omega.studio.json"), "utf8")) as { name: string }).name;
      expect(name.length).toBeGreaterThanOrEqual(14);
      const { watched, page } = await open(390, 844, entry);
      try {
        const crumb = await page.evaluate(() => {
          const element = document.querySelector<HTMLElement>('[data-testid="header"] .crumb-project')!;
          return { scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, width: element.getBoundingClientRect().width, title: element.getAttribute("title") ?? "" };
        });
        console.log("CRUMB390", where, JSON.stringify(crumb));
        expect(crumb.scrollWidth, `the project's crumb is cut: ${JSON.stringify(crumb)}`).toBeLessThanOrEqual(crumb.clientWidth);
        expect(entry === undefined ? crumb.title.split(" · ")[0] : crumb.title).toBe(name);
        const { height, controls } = await headerControls(page);
        const tops = controls.map((control) => control.top);
        expect(Math.max(...tops) - Math.min(...tops), `control tops ${JSON.stringify(controls)}`).toBeLessThanOrEqual(2);
        expect(height, "header height is one row").toBeLessThanOrEqual(Math.max(...controls.map((control) => control.height)) + 12);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      } finally { await watched.context.close(); }
    }, 60_000);
  }

  it("on a phone (390 px), the chip shows a short caller name in full, at one width on Home, an agent and a workflow page", async () => {
    const widths: number[] = [];
    for (const entry of [undefined, "support", "router"] as const) {
      const { watched, page } = await open(390, 844, entry, "robin-reader");
      try {
        if (entry === "router") await page.waitForSelector('[data-testid="header-conversations"]');
        const chip = await page.evaluate(() => {
          const button = document.querySelector<HTMLElement>('[data-testid="caller-chip"]')!;
          const words = button.querySelector<HTMLElement>(".caller-chip-words")!;
          return { cut: words.scrollWidth > words.clientWidth + 0.5, width: Math.round(button.getBoundingClientRect().width) };
        });
        expect(chip.cut, "the chip's words are cut").toBe(false);
        widths.push(chip.width);
      } finally { await watched.context.close(); }
    }
    expect(new Set(widths).size, `chip widths ${JSON.stringify(widths)}`).toBe(1);
  }, 120_000);

  it("on a phone (390 px), the Runs sheet's Close keeps its word inside its border", async () => {
    const { watched, page } = await open(390, 844, "tree");
    try {
      if (await page.locator('[data-testid="input-panel"]').count() > 0) { await page.keyboard.press("Escape"); await page.waitForSelector('[data-testid="input-panel"]', { state: "detached" }); }
      await page.locator('[data-testid="run-menu"]').click();
      await page.locator('[data-testid="run-menu-runs"]').click();
      await page.waitForSelector('[data-testid="runs-close"]');
      const close = await page.evaluate(() => {
        const button = document.querySelector<HTMLElement>('[data-testid="runs-close"]')!;
        const box = button.getBoundingClientRect();
        return { overflows: button.scrollWidth > button.clientWidth + 0.5, shrinks: getComputedStyle(button).flexShrink !== "0", right: box.right };
      });
      expect(close.overflows, "Close's word overflows its button").toBe(false);
      // However long the sheet's about line, Close keeps the width of its word.
      expect(close.shrinks, "Close shrinks below its word").toBe(false);
      expect(close.right).toBeLessThanOrEqual(390);
    } finally { await watched.context.close(); }
  }, 60_000);

  // A header holding the conversations button and the Story / Map toggle may need two rows; then it is exactly two, nothing overlaps, and every control is a 44 px target.
  for (const [where, user] of [["a workflow page with conversations and Story / Map", undefined], ["the same with a long caller name", "a-reviewer-with-a-very-long-sign-in-name"]] as const) {
    it(`on a phone (390 px), ${where}: at most two rows, no overlap, 44 px targets, no sideways scroll`, async () => {
      const { watched, page } = await open(390, 844, "router", user);
      try {
        await page.waitForSelector('[data-testid="header-conversations"]');
        await page.waitForSelector(".view-toggle, .view-toggle-one");
        await page.waitForTimeout(300);
        const { height, controls } = await headerControls(page);
        console.log("HEADER390TOGGLES", where, JSON.stringify({ height, controls }));
        const names = controls.map((control) => control.name);
        expect(names, "the toggle-holding header").toContain("header-conversations");
        const rows = [...new Set(controls.map((control) => Math.round(control.top / 10)))];
        expect(rows.length, `rows of ${JSON.stringify(controls)}`).toBeLessThanOrEqual(2);
        // Two rows: the header is two 44 px rows and their padding, not three.
        expect(height, "header height").toBeLessThanOrEqual(rows.length * 44 + 16);
        for (const control of controls) { expect(control.height, `${control.name} height`).toBeGreaterThanOrEqual(44); expect(control.right, `${control.name} right`).toBeLessThanOrEqual(390); expect(control.left).toBeGreaterThanOrEqual(0); }
        for (const a of controls) for (const b of controls) {
          if (a === b) continue;
          const apart = a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.top + a.height <= b.top + 0.5 || b.top + b.height <= a.top + 0.5;
          expect(apart, `${a.name} and ${b.name} overlap: ${JSON.stringify([a, b])}`).toBe(true);
        }
        const chip = controls.find((control) => control.name === "caller-chip")!;
        expect(chip.right - chip.left, "the chip keeps its icon readable").toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        const header = await page.evaluate(() => { const r = document.querySelector<HTMLElement>('[data-testid="header"]')!.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
        const chipBox = await page.locator('[data-testid="caller-chip"]').boundingBox();
        expect(chipBox!.y + chipBox!.height, "the chip is inside the header").toBeLessThanOrEqual(header.bottom + 0.5);
      } finally { await watched.context.close(); }
    }, 60_000);
  }

  it("on a phone, Deploy, Schedules and Stop or resume are the ☰ menu's Deployment items, not the caller chip's: Deploy off, with its reason on its own line, for a project user the server refuses it", async () => {
    const { watched, page } = await open(390, 844);
    try {
      await page.locator('[data-testid="header-menu"]').click();
      const group = page.locator('[data-testid="header-menu-deployment"]');
      await group.waitFor();
      expect(await group.isVisible(), "the ☰ menu's Deployment group shows on a phone").toBe(true);
      // The heading's words as written (the stylesheet draws them in capitals, which innerText would report).
      expect((await group.locator(".header-places-head").textContent())?.trim()).toBe("Deployment");
      // The same per-caller list the popover's "You can't" rows read (info.caller.may), asked of the real server: it refuses this user
      // Deploy (operator-only), so the item is off in the one refused style, its reason in words under its label.
      const deploy = page.locator('[data-testid="header-menu-deploy"]');
      expect(await deploy.getAttribute("aria-disabled")).toBe("true");
      // The reason is its own line beside the item, linked to it, so the item's name stays its label alone.
      const noteId = await deploy.getAttribute("aria-describedby");
      expect(noteId).not.toBeNull();
      expect(await page.locator(`[id="${noteId!}"]`).textContent()).toBe("Only the server operator can deploy");
      expect((await deploy.textContent())?.trim()).toBe("Deploy");
      const lines = await deploy.evaluate((element) => {
        const note = document.getElementById(element.getAttribute("aria-describedby")!)!;
        const label = document.createRange();
        label.setStart(element.firstChild!, 0); label.setEnd(element.firstChild!, (element.firstChild!.textContent ?? "").length);
        return { label: element.firstChild?.textContent ?? "", labelBottom: label.getBoundingClientRect().bottom, noteTop: note.getBoundingClientRect().top };
      });
      expect(lines.label).toBe("Deploy");
      expect(lines.noteTop, "the reason starts on a line under the label").toBeGreaterThanOrEqual(lines.labelBottom - 1);
      // The header's own Deploy and Schedules have left the row: the menu's items stand in for them.
      expect(await page.locator('[data-testid="header-deploy"]').isVisible()).toBe(false);
      expect(await page.locator(".header-schedules").isVisible()).toBe(false);
      // Schedules opens the same panel as the header's button.
      await page.locator('[data-testid="header-menu-schedules"]').click();
      await page.waitForSelector("#schedules-title");
      await page.keyboard.press("Escape");
      await page.waitForSelector("#schedules-title", { state: "detached" });
      // The caller chip's popover no longer holds any deployment control.
      await page.locator('[data-testid="caller-chip"]').click();
      await page.waitForSelector('[data-testid="caller-popover"]');
      expect(await page.locator('[data-testid="caller-popover"] [data-testid^="caller-open-"]').count(), "no caller-open-* in the popover").toBe(0);
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 60_000);

  it("at 1440 px Home keeps Deploy and Schedules as top-level header controls, with Stop or resume beside a refused Deploy and each reason inside the header", async () => {
    const { watched, page } = await open(1440, 900);
    try {
      const { controls } = await headerControls(page);
      console.log("HEADER1440", JSON.stringify(controls.map((control) => control.name)));
      const names = controls.map((control) => control.name);
      // Before the deployment controls left the caller's popover this was 8 (brand, Deploy, Schedules, Projects, Runs, Review, the
      // caller chip, the theme). The server refuses this user Deploy, so DeployAction now also draws Stop or resume in the header
      // (off too: stopping is operator-only), the one way to it for a caller who can't open Deploy: 9, named one by one.
      expect([...names].sort()).toEqual(["brand", "header-nav header-schedules", "caller-chip", "header-deploy", "header-stop", "projects-link", "review-open", "runs-open", "theme-toggle"].sort());
      expect(await page.locator('[data-testid="header-deploy"]').isDisabled()).toBe(true);
      expect(await page.locator('[data-testid="header-stop"]').isDisabled()).toBe(true);
      // Each refused control's reason is the line under it, inside the header's height (not spilling over the page under it).
      const reasons = await page.evaluate(() => {
        const header = document.querySelector<HTMLElement>('[data-testid="header"]')!.getBoundingClientRect();
        return { bottom: header.bottom, notes: [...document.querySelectorAll<HTMLElement>('[data-testid="header"] .header-act > .refused-note')].map((note) => ({ words: note.textContent, bottom: note.getBoundingClientRect().bottom })) };
      });
      expect(reasons.notes.map((note) => note.words)).toEqual(["Only the server operator can deploy", "Only the server operator can stop this server"]);
      for (const note of reasons.notes) expect(note.bottom, `${note.words ?? ""} ends inside the header`).toBeLessThanOrEqual(reasons.bottom + 0.5);
      expect(await page.locator('[data-testid="caller-more"]').count()).toBe(0);
      // The ☰ menu's Deployment group is not drawn on a wide screen: the header's own buttons are the way.
      expect(await page.locator('[data-testid="header-menu"]').isVisible()).toBe(false);
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 60_000);
});
