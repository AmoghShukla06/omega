// The spawn approval card in Chat, hit-tested: the docs project's lead agent (docs/public-docs/orchestration/subagents.md,
// "Subagents in Omega Studio") calls subagent_session_start against a scripted OpenAI-compatible server on 127.0.0.1.
// When the card waits, the centre of its Approve and Reject buttons is the button itself (or inside it), at 390x844
// and 1440x900, on a fresh load of the thread and without scrolling. Deterministic fixture model; no live provider.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { StudioClient } from "@omega/studio-protocol/client";
import { artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, REPO, type DevServer } from "./harness.js";

const SIZES = [{ width: 390, height: 844 }, { width: 1440, height: 900 }];
const input = '[data-testid="chat-input"]';

/** Scripted replies: the first completion calls subagent_session_start, every later one is plain text. */
function fakeModel(): Promise<{ server: Server; url: string; requests: number[] }> {
  const requests: number[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      const asked = JSON.parse(body || "{}") as { stream?: boolean; model?: string };
      requests.push(requests.length);
      const first = requests.length === 1;
      const message = first
        ? { role: "assistant", content: null, tool_calls: [{ id: "call_spawn_1", type: "function",
            function: { name: "subagent_session_start", arguments: JSON.stringify({ profileId: "reviewer", task: "Review the diff in src/a.ts" }) } }] }
        : { role: "assistant", content: "The reviewer reports: looks fine." };
      const finish = first ? "tool_calls" : "stop";
      const base = { id: `chatcmpl-${requests.length}`, created: 1, model: asked.model ?? "my-model-name" };
      if (asked.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const delta = first
          ? { role: "assistant", tool_calls: [{ index: 0, id: "call_spawn_1", type: "function", function: { name: "subagent_session_start", arguments: (message as any).tool_calls[0].function.arguments } }] }
          : { role: "assistant", content: message.content };
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests })));
}

describe.each(e2eEngines())("a spawn approval's buttons are hit-testable in %s", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let model: Awaited<ReturnType<typeof fakeModel>>;
  let threadId: string;

  beforeAll(async () => {
    model = await fakeModel();
    ws = await workspace(`subagent-approval-hit-${engine}`);
    const docs = path.join(REPO, "examples", "docs", "orchestration", "subagents", "studio-project");
    const agent = (await readFile(path.join(docs, "agent.ts"), "utf8")).replace("https://llm.example.com/v1", model.url);
    expect(agent).toContain(model.url);
    await writeFile(path.join(ws.project, "agent.ts"), agent);
    await writeFile(path.join(ws.project, "omega.studio.json"), await readFile(path.join(docs, "omega.studio.json"), "utf8"));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
    threadId = (await client.createThread({ entryId: "lead" })).id;
    // Send through the page once, as a person does, and wait for the approval card.
    const watched = await watchedContext(browser, { viewport: SIZES[1]! });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.evaluate((id) => { location.hash = `#/t/${id}`; }, threadId);
    await page.waitForSelector(input);
    await page.locator(input).fill("Hand the diff to the reviewer");
    await page.locator(input).press("Enter");
    await page.getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: 60_000 });
    await watched.context.close();
  }, 180_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    await new Promise((done) => model?.server.close(done));
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function hit(page: Page, name: string): Promise<{ ok: boolean; box: unknown; covered: string }> {
    return page.evaluate((label) => {
      const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label && item.closest(".chat-decision, [data-testid='decision-card']") !== null);
      if (button === undefined) return { ok: false, box: null, covered: "no such button" };
      const rect = button.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const found = document.elementFromPoint(x, y);
      const describe = (el: Element | null) => el === null ? "nothing (outside the viewport)" : `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}[${el.getAttribute("data-testid") ?? el.className}]`;
      return { ok: found !== null && button.contains(found), box: { x, y, width: rect.width, height: rect.height, viewport: [innerWidth, innerHeight] }, covered: describe(found) };
    }, name);
  }

  for (const viewport of SIZES) it(`${viewport.width}x${viewport.height}: Approve and Reject are the element at their centre at first paint`, async () => {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    try {
      await page.goto(dev.link);
      await page.evaluate((id) => { location.hash = `#/t/${id}`; }, threadId);
      await page.reload();
      await page.waitForSelector(input);
      await page.getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.waitForTimeout(500); // layout settles; no scrolling by the test
      await page.screenshot({ path: path.join(artifactsDir(), `${engine}-subagent-approval-${viewport.width}.png`) });
      const approve = await hit(page, "Approve");
      const reject = await hit(page, "Reject");
      const seen = `Approve ${JSON.stringify(approve)}; Reject ${JSON.stringify(reject)}`;
      expect([approve.ok, reject.ok], `at ${viewport.width}: ${seen}`).toEqual([true, true]);
    } finally { await watched.context.close(); }
  }, 90_000);
  // The Reason box is required to reject; at first paint (fresh load and reload, no click, no scroll) it is the element at its centre.
  for (const viewport of SIZES) it(`${viewport.width}x${viewport.height}: the Reason box is the element at its centre at first paint, on load and on reload`, async () => {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    try {
      await page.goto(dev.link);
      await page.evaluate((id) => { location.hash = `#/t/${id}`; }, threadId);
      for (const pass of ["load", "reload"]) {
        await page.reload();
        await page.waitForSelector(input);
        await page.getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: 30_000 });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await page.waitForTimeout(500); // layout settles; no scrolling by the test
        const result = await page.evaluate(() => {
          const box = document.querySelector<HTMLElement>(".chat-decision [data-testid='decision-reason'], [data-testid='decision-card'] [data-testid='decision-reason']");
          if (box === null) return { ok: false, covered: "no Reason box" };
          const rect = box.getBoundingClientRect();
          const found = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          const covered = found === null ? "nothing (outside the viewport)" : `${found.tagName.toLowerCase()}[${found.getAttribute("data-testid") ?? found.className}]`;
          return { ok: found === box, covered };
        });
        if (pass === "load") await page.screenshot({ path: path.join(artifactsDir(), `${engine}-subagent-reason-first-paint-${viewport.width}.png`) });
        expect(result.ok, `at ${viewport.width} (${pass}): element at the Reason box centre is ${result.covered}`).toBe(true);
      }
    } finally { await watched.context.close(); }
  }, 90_000);
  // Keyboard focus on the Arguments box must not end under the sticky foot: the browser scrolls the focused box so its first lines (48px) lie above the foot, even where the box is taller than the room above it.
  for (const viewport of [{ width: 390, height: 600 }, { width: 720, height: 450 }, { width: 1440, height: 900 }]) it(`${viewport.width}x${viewport.height}: focusing the Arguments box leaves its first lines clear of the sticky foot`, async () => {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    try {
      await page.goto(dev.link);
      await page.evaluate((id) => { location.hash = `#/t/${id}`; }, threadId);
      await page.reload();
      await page.waitForSelector(input);
      await page.getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.waitForTimeout(500);
      // The Arguments box opens on Edit arguments.
      await page.locator("[data-testid='tool-edit']").last().click();
      await page.locator("[data-testid='tool-raw']").focus();
      await page.waitForTimeout(500);
      const result = await page.evaluate(() => {
        const box = document.querySelector<HTMLElement>("[data-testid='tool-raw']");
        if (box === null) return { ok: false, covered: "no Arguments box" };
        const rect = box.getBoundingClientRect();
        const foot = document.querySelector<HTMLElement>(".decision-foot");
        const overlap = foot === null ? 0 : Math.max(0, Math.min(rect.top + 48, foot.getBoundingClientRect().bottom) - Math.max(rect.top, foot.getBoundingClientRect().top));
        return { ok: overlap < 1, covered: `${overlap}px of the box's first 48px lies under the foot` };
      });
      expect(result.ok, `at ${viewport.width}x${viewport.height}: ${result.covered}`).toBe(true);
    } finally { await watched.context.close(); }
  }, 90_000);
  // The Reason box is required to reject; the sticky action bar must not cover it once Reject asks for it.
  for (const viewport of SIZES) it(`${viewport.width}x${viewport.height}: Reject with an empty reason leaves the Reason box visible and focused`, async () => {
    const watched = await watchedContext(browser, { viewport });
    const page = await watched.context.newPage();
    try {
      await page.goto(dev.link);
      await page.evaluate((id) => { location.hash = `#/t/${id}`; }, threadId);
      await page.reload();
      await page.waitForSelector(input);
      await page.getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.waitForTimeout(500);
      await page.getByRole("button", { name: "Reject", exact: true }).click();
      await page.waitForTimeout(500); // smooth scrolling settles
      await page.screenshot({ path: path.join(artifactsDir(), `${engine}-subagent-reason-${viewport.width}.png`) });
      const result = await page.evaluate(() => {
        const box = document.querySelector<HTMLElement>(".chat-decision [data-testid='decision-reason'], [data-testid='decision-card'] [data-testid='decision-reason']");
        if (box === null) return { ok: false, focused: false, covered: "no Reason box" };
        const rect = box.getBoundingClientRect();
        const found = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        const covered = found === null ? "nothing (outside the viewport)" : `${found.tagName.toLowerCase()}[${found.getAttribute("data-testid") ?? found.className}]`;
        return { ok: found === box, focused: document.activeElement === box, covered };
      });
      expect(result.ok, `at ${viewport.width}: element at the Reason box centre is ${result.covered}`).toBe(true);
      expect(result.focused, `at ${viewport.width}: the Reason box is document.activeElement`).toBe(true);
    } finally { await watched.context.close(); }
  }, 90_000);
});
