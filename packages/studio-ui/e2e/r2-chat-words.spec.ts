import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("r2-chat-words");
  dev = await startDev(ws.project, ws.env);
  for (const name of ["Release notes", "Package review", "Launch checks"]) {
    await dev.api("/studio/v1/threads", { entryId: "tree", name });
  }
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it.each([
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
])(
  "uses chat wording in the tree rail at $width × $height",
  async (viewport) => {
    const watched = await watchedContext(browser, { viewport });
    watched.context.setDefaultTimeout(15_000);
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link, { waitUntil: "domcontentloaded" });
      await page.locator(S.entryRow("tree")).click();
      await page
        .getByTestId("input-panel")
        .getByRole("button", { name: "Close panel", exact: true })
        .click();
      const rail = page.locator(S.rail);
      const toggle = rail.getByTestId("rail-toggle");
      const showLabel = await toggle.getAttribute("aria-label");
      await toggle.click();
      const footer = rail.locator("footer.rail-foot");
      expect(await footer.getByRole("button").innerText()).toBe("New chat");
      expect(await rail.getAttribute("aria-label")).toBe("Chats");
      expect(await rail.getByRole("heading", { level: 2 }).textContent()).toBe("Chats");
      expect(showLabel).toMatch(/^Show chats\b/);
      expect(await toggle.getAttribute("aria-label")).toMatch(/^Hide chats\b/);
      expect(await rail.getByTestId("thread-search").getAttribute("title")).toBe("Search ( / )");
      expect(await footer.locator("label").getAttribute("title")).toBe(
        "Each turn stands alone: it joins no chat and starts none",
      );

      const row = rail.locator(S.threadRow).first();
      const rowTrigger = row.getByTestId("thread-menu");
      await rowTrigger.click();
      const rowMenu = page.getByRole("menu");
      await rowMenu.waitFor();
      // The link action's label is pinned in thread-link.test.tsx and thread-state-clicks.spec.ts.
      const rowLabels = await rowMenu
        .locator('[role="menuitem"]:not([data-testid="thread-copy-link"])')
        .allTextContents();
      expect(rowLabels.length).toBeGreaterThan(0);
      expect(rowLabels.join(" ")).not.toMatch(/thread|conversation/i);
      await rowMenu.getByTestId("thread-rename").click();
      const rename = row.getByTestId("thread-rename-field");
      expect(await rename.getAttribute("aria-label")).toBe("Chat name");
      expect(await rename.getAttribute("placeholder")).toBe("Chat name");
      await rename.press("Escape");

      const railTrigger = rail.getByTestId("rail-menu");
      expect(await railTrigger.getAttribute("aria-label")).toBe("More for chats");
      await railTrigger.click();
      const railMenu = rail.getByRole("menu");
      await railMenu.waitFor();
      const railLabels = (await railMenu.getByRole("menuitem").allTextContents()).map((label) =>
        label.trim(),
      );
      expect(railLabels).toContain("Delete chats older than…");
      expect(railLabels.join(" ")).not.toMatch(/thread|conversation/i);
      await railMenu.getByTestId("rail-prune").click();
      expect(await rail.getByTestId("prune-panel").getAttribute("aria-label")).toBe(
        "Delete old chats",
      );
      if (process.env.UI925R2_SHOTS) {
        await page.screenshot({
          path: join(process.env.UI925R2_SHOTS, `5b-${viewport.width}.png`),
        });
      }
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  },
  60_000,
);
