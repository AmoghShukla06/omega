// JOURNEY-STUDIO step 2, build an agent: in the chat of the agent `omega init --model echo` made, New assistant is
// on screen beside the assistant choice, both while the agent has no assistant and once it has one. Its form takes Name,
// Model and Instructions, and Save adds the assistant to the list after the agent's own. A second one made the same way is
// listed too; the person picks it, and one message run with it says "Ran with <name> (v1)". Chromium, the BUILT omega dev,
// keyless and loopback only, at 1440x900 and at 390x844 (a phone, touch), each width in a folder of its own.
//   pnpm --filter @omega/studio-ui exec vitest run --dir e2e e2e/journey-new-assistant.spec.ts

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, type DevServer } from "./harness.js";
import { initWorkspace, type L5Workspace } from "./l5-support.js";

const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "390", width: 390, height: 844 }] as const;

describe("JOURNEY-STUDIO step 2: New assistant makes a second assistant, listed and used for a run (Chromium, built omega dev, echo model)", () => {
  let browser: Browser;
  const made: L5Workspace[] = [];
  const devs: DevServer[] = [];

  beforeAll(async () => {
    for (const size of SIZES) {
      const ws = await initWorkspace(`journey-new-assistant-${size.name}`);
      made.push(ws);
      devs.push(await startDev(ws.project, ws.env));
    }
    browser = await launchEngine("chromium", made[0]!.env);
  }, 240_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    for (const ws of made) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  SIZES.forEach((size, index) => {
    it(`at ${size.name}: New assistant twice from the bar, both listed after the own assistant, the second picked and run once`, async () => {
      const phone = size.width < 600;
      const watched = await watchedContext(browser, {
        viewport: { width: size.width, height: size.height },
        ...(phone ? { hasTouch: true, isMobile: true } : {})
      });
      const page = await watched.context.newPage();
      const first = `Refund helper ${size.name}`;
      const second = `Short helper ${size.name}`;
      const asked = `Is my refund for order B-${size.name} on its way?`;
      const settingsOpen = async () => {
        if (phone && await page.getByTestId("run-settings-summary").getAttribute("aria-expanded") !== "true") await page.getByTestId("run-settings-summary").click();
      };
      const sheet = page.getByTestId("preset-sheet");
      // New assistant beside the assistant choice (the sheet closed), its form filled in, then Save.
      const make = async (name: string, instructions: string) => {
        await settingsOpen();
        const offer = page.getByRole("button", { name: "New agent", exact: true }).filter({ visible: true }).first();
        await offer.waitFor({ timeout: 30_000 });
        await offer.click();
        const form = page.getByRole("form", { name: "New agent", exact: true });
        await form.waitFor();
        await form.getByTestId("preset-name").fill(name);
        await form.getByTestId("preset-model").fill("echo");
        await form.getByTestId("preset-instructions").fill(instructions);
        await form.getByTestId("preset-save").click();
        await sheet.locator('[data-testid="preset-row"]', { hasText: name }).waitFor({ timeout: 30_000 });
      };
      try {
        await page.goto(devs[index]!.link);
        await page.locator('[data-testid="entries-home"][data-state="ready"]').waitFor();
        await page.locator('[data-testid="agent-card"][data-entry-id="agent"]').getByTestId("card-open").click();
        await page.getByTestId("chat-input").waitFor();

        // The first assistant, from the empty choice.
        await make(first, "Answer refund questions in one short sentence.");
        await sheet.getByTestId("preset-sheet-close").click();
        await sheet.waitFor({ state: "detached" });

        // The second, offered the same way once the agent has one.
        await make(second, "Answer in five words or fewer.");
        // The list holds the agent's own assistant first, then the two made here.
        const rows = sheet.getByTestId("preset-row");
        await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(3);
        expect(await rows.first().innerText()).toContain("own agent");
        expect(await sheet.locator('[data-testid="preset-row"]', { hasText: first }).count()).toBe(1);
        expect(await sheet.locator('[data-testid="preset-row"]', { hasText: second }).count()).toBe(1);
        await sheet.getByTestId("preset-sheet-close").click();
        await sheet.waitFor({ state: "detached" });

        // Picked for the next run, in the bar's choice.
        await settingsOpen();
        const picker = page.getByTestId("preset-picker").filter({ visible: true }).first();
        const option = picker.locator("option", { hasText: second });
        await picker.selectOption({ value: (await option.getAttribute("value"))! });
        await expect.poll(async () => (await picker.locator("option:checked").innerText())).toContain(second);
        if (phone) await page.getByTestId("run-settings-close").click();

        // One run with it: the echo model answers, and the reply says which assistant it ran with.
        await page.getByTestId("chat-input").fill(asked);
        await page.getByTestId("chat-send").click();
        const reply = page.locator('[data-testid="chat-message"]', { hasText: `Echo: ${asked}` });
        await reply.waitFor({ timeout: 60_000 });
        await expect.poll(() => reply.innerText(), { timeout: 30_000 }).toContain("Done");
        await expect.poll(() => page.locator(".chat-main").innerText(), { timeout: 30_000 }).toContain(`Ran with ${second} (v1)`);
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
      } finally {
        await watched.context.close();
      }
    }, 240_000);
  });
});
