// step 1 (token), behind omega serve started with --token-file .omega/serve/token --create-token-file: a wrong token
// pasted on the first card reaches the rejected card at once, with omega serve's refusal and where the right token is (the
// token file the server reads and a command that prints it); the right token from that file then opens Studio. No token
// shows on the page. Chromium at 1440x900 and 390x844 (touch), the built omega serve running the Studio fixture project;
// deterministic (keyless, loopback only).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { artifactsDir, CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const WRONG = "sk-not-the-token-0000";
const REFUSED = "That server token was not accepted. Check it and paste it again. If it still fails, ask your operator for a new server token.";

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;
let token = "";

beforeAll(async () => {
  ws = await workspace("tokenrec-serve-wrong-key");
  serve = spawn(process.execPath, [CLI, "serve", "--port", "0", "--token-file", ".omega/serve/token", "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv(ws.env), stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  serve.stderr!.on("data", (chunk) => { out += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    serve!.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) { url = found[1]!; resolve(); } });
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
  });
  token = readFileSync(path.join(ws.project, ".omega", "serve", "token"), "utf8").trim();
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each([
  { name: "1440", options: { viewport: { width: 1440, height: 900 } } },
  { name: "390", options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } }
])("omega serve token card at $name", ({ name, options }) => {
  it("a wrong token reaches the rejected card at once, naming the token file and its command; the right token opens Studio", async () => {
    const watched = await watchedContext(browser, options);
    const page = await watched.context.newPage();
    try {
      await page.goto(`${url}/`);
      const gate = page.locator('[data-testid="gate"]');
      await expect.poll(() => gate.getAttribute("data-gate"), { timeout: 30_000 }).toBe("no-token");
      expect(await page.locator('[data-testid="gate-key-where"]').count(), "the first card names the token file").toBe(1);

      await page.locator('[data-testid="gate-key"]').fill(WRONG);
      const asked = Date.now();
      await page.locator('[data-testid="gate-primary"]').click();
      const problem = page.locator('[data-testid="gate-problem"]');
      await problem.waitFor({ timeout: 5_000 });
      expect(Date.now() - asked, "the refusal shows at once").toBeLessThan(5_000);
      expect(await gate.getAttribute("data-gate")).toBe("rejected");
      expect(await problem.textContent()).toBe(REFUSED);
      const where = page.locator('[data-testid="gate-key-where"]');
      await where.waitFor({ timeout: 5_000 });
      expect(await where.textContent()).toContain("The token is in the file this server reads with --token-file: .omega/serve/token");
      expect(await where.locator('[data-testid="token-command"]').textContent()).toBe("cat .omega/serve/token");
      expect(await where.isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no sideways scroll").toBe(true);
      expect((await page.content()).includes(token), "the token itself is not on the page").toBe(false);
      await page.screenshot({ path: path.join(artifactsDir(), `tokenrec-${name}-rejected.png`) });

      await page.locator('[data-testid="gate-key"]').fill(token);
      await page.locator('[data-testid="gate-primary"]').click();
      await gate.waitFor({ state: "detached", timeout: 30_000 });
      expect((await page.content()).includes(token), "the token itself is not on the page").toBe(false);
      expect(watched.errors, "page errors").toEqual([]);
    } finally { await watched.context.close(); }
  }, 120_000);
});
