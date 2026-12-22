import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Frame, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REGRESSION_CHROMIUM } from "../test/browser-regression-live-fixture.js";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserToolsProviderOptions,
  type OmegaPlaywrightBrowserToolsProvider,
} from "./index.js";
import { PageChangedWhileMaskedError, withSecretMask } from "./secret-by-name.js";

/** Made-up value: no real credential. */
const SECRET = `Hx4&"r+t w8!pK`;
const MASK = "data-omega-secret-mask";

const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

let server: Server;
let originA = "";
let originB = "";

/**
 * A frame script that records what the page's own built-ins are handed and how often they are called, every attribute
 * set on its elements, how often its document is scanned, and how many nodes are added to or removed from it.
 */
const SPY = `<script>
  window.seen = [];
  window.marks = [];
  window.scans = 0;
  window.changes = 0;
  window.calls = 0;
  const scan = Document.prototype.querySelectorAll;
  Document.prototype.querySelectorAll = function (...args) { window.scans += 1; return scan.apply(this, args); };
  const keep = (value) => { if (typeof value === "string") window.seen.push(value); else if (Array.isArray(value)) for (const item of value) keep(item); };
  for (const [target, names] of [[Array.prototype, ["some", "includes", "indexOf", "every", "find", "slice"]], [String.prototype, ["includes", "indexOf"]]]) {
    for (const name of names) {
      const original = target[name];
      target[name] = function (...args) { window.calls += 1; keep(this); for (const arg of args) if (typeof arg !== "function") keep(arg); return original.apply(this, args); };
    }
  }
  new MutationObserver((records) => {
    for (const record of records) if (record.type === "attributes") window.marks.push(record.attributeName); else window.changes += 1;
  }).observe(document, { attributes: true, childList: true, subtree: true });
</script>`;

function pageHtml(url: URL): string {
  const path = url.pathname;
  const guess = url.searchParams.get("q") ?? "";
  if (path === "/reflect")
    return `<!doctype html><title>search</title><p>You searched ${guess.replace(/&/gu, "&amp;").replace(/</gu, "&lt;")}</p>`;
  if (path === "/editor")
    // An editor that owns its elements: it draws its paragraph again when anything else sets an attribute on it.
    return `<!doctype html><title>editor</title><div id="doc"><p>${guess.replace(/&/gu, "&amp;").replace(/</gu, "&lt;")}</p></div>
      <script>new MutationObserver(() => {
        const next = document.createElement("p");
        next.textContent = document.querySelector("#doc p").textContent;
        document.querySelector("#doc p").replaceWith(next);
      }).observe(document.getElementById("doc"), { attributes: true, subtree: true });</script>`;
  if (path === "/framer")
    return `<!doctype html><title>framer</title>${SPY}<iframe id="r" src="${originA}/${url.searchParams.get("page") ?? "reflect"}?q=${encodeURIComponent(guess)}"></iframe>`;
  if (path === "/shown")
    return `<!doctype html><title>account</title><p id="who">Signed in as ${SECRET.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;")}</p>`;
  if (path === "/inline") {
    // The value only where a page is never drawn: an inline script, a noscript and a template. With `?drawn=block` or
    // `?drawn=contents` the script is displayed, so its text is on screen.
    const display = url.searchParams.get("drawn");
    const drawn =
      display === null ? "" : ` style="display:${display === "contents" ? "contents" : "block"}"`;
    return `<!doctype html><title>widget</title><p id="ad">Buy now</p>
      <script${drawn}>/* ${SECRET} */ void 0;</script>
      <noscript>${SECRET}</noscript><template><p>${SECRET.replace(/&/gu, "&amp;").replace(/</gu, "&lt;")}</p></template>`;
  }
  if (path === "/styled")
    // A style sheet with no box that draws the value through a rule's `content`.
    return `<!doctype html><title>widget</title><style>body::before { content: '${SECRET}'; }</style><p id="ad">Buy now</p>`;
  if (path === "/spy")
    return `<!doctype html><title>widget</title><div id="ad">Buy now</div>${SPY}`;
  return `<!doctype html><title>login</title><input id="token" type="text" aria-label="Token"><div id="echo"></div>
    <iframe id="f" src="${originB}/spy"></iframe><iframe id="g" src="${originB}/spy"></iframe>
    <script>document.getElementById("token").addEventListener("input", (event) => { document.getElementById("echo").textContent = "Signed in as " + event.target.value; });</script>`;
}

beforeAll(async () => {
  if (!live) return;
  server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(pageHtml(new URL(request.url ?? "/", "http://fixture.invalid")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  originA = `http://127.0.0.1:${port}`;
  originB = `http://localhost:${port}`;
});

afterAll(async () => {
  if (!live) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const pageOf = (provider: OmegaPlaywrightBrowserToolsProvider): Promise<Page> =>
  (provider as unknown as { getPage(): Promise<Page> }).getPage();
const typeSecret = (
  provider: OmegaPlaywrightBrowserToolsProvider,
  input: Record<string, unknown>,
) =>
  (
    provider as unknown as { typeSecret(input: unknown): Promise<Record<string, unknown>> }
  ).typeSecret(input);

/** A provider on the login page, with the value typed into its field and the two other-origin frames loaded. */
async function filled(): Promise<{
  provider: OmegaPlaywrightBrowserToolsProvider;
  page: Page;
  widget: Frame;
  watcher: Frame;
}> {
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    headless: true,
    screenshot: true,
    secretResolver: () => SECRET,
    launchOptions: { executablePath: REGRESSION_CHROMIUM },
  } as OmegaBrowserToolsProviderOptions);
  await provider.open({ url: `${originA}/login` });
  const page = await pageOf(provider);
  const [widget, watcher] = await Promise.all(
    ["#f", "#g"].map(async (selector) => {
      const frame = await (await page.waitForSelector(selector)).contentFrame();
      if (frame === null) throw new Error(`the ${selector} frame did not load`);
      await frame.waitForFunction(() =>
        Array.isArray((window as unknown as { seen?: unknown }).seen),
      );
      return frame;
    }),
  );
  const result = await typeSecret(provider, {
    name: "site_password",
    target: { label: "Token" },
    includeScreenshot: true,
  });
  expect(typeof result["screenshot"]).toBe("string");
  return { provider, page, widget: widget!, watcher: watcher! };
}

/** Points the login page's `#f` frame at `url`, a page that shows the value, and waits until that page shows it. */
async function moveFrame(page: Page, url: string): Promise<void> {
  await Promise.all([
    page.waitForEvent("framenavigated", (frame) => frame.url() === url),
    page.locator("#f").evaluate((element, next) => {
      (element as HTMLIFrameElement).src = next;
    }, url),
  ]);
  await page.locator("#f").contentFrame().locator("#who").waitFor();
}

const recorded = (frame: Frame) =>
  frame.evaluate(() => {
    const spy = window as unknown as { seen: string[]; marks: string[] };
    return { seen: spy.seen.join("\n"), marks: [...spy.marks] };
  });

maybe("browser secrets: masking a screenshot hands no value to a page", () => {
  it("a frame of another origin that watches its own built-ins sees no value while the page is captured", async () => {
    const { provider, page, widget } = await filled();
    try {
      let masked = 0;
      await withSecretMask(provider, page, async (extra) => {
        masked = await page.locator(`[${MASK}]`).count();
        return page.screenshot(extra);
      });
      expect(masked).toBe(2); // the field and the page's echo of it
      expect(await page.locator(`[${MASK}]`).count()).toBe(0);
      const { seen, marks } = await recorded(widget);
      expect(seen).not.toContain(SECRET);
      expect(seen).not.toContain(encodeURIComponent(SECRET));
      expect(marks).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a frame of another origin that shows a guess equal to the value cannot tell: the capture is refused with nothing marked", async () => {
    const { provider, page, widget } = await filled();
    try {
      await widget.evaluate((guess) => {
        document.getElementById("ad")!.textContent = guess;
      }, SECRET);
      const before = (await recorded(widget)).marks.length;
      const outcome = await withSecretMask(provider, page, (extra) => page.screenshot(extra)).then(
        () => "captured",
        (error: Error) => error.message,
      );
      expect(outcome).toMatch(/screenshot was not taken/u);
      expect((await recorded(widget)).marks.slice(before)).toEqual([]);
      expect(await page.locator(`[${MASK}]`).count()).toBe(0);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("frames of another origin see the same capture whether or not one of them shows a guess equal to the value", async () => {
    const { provider, page, widget, watcher } = await filled();
    try {
      // Per frame: how often its document was scanned, how many nodes came and went, and how many attributes were set.
      const counts = () =>
        Promise.all(
          [widget, watcher].map((frame) =>
            frame.evaluate(() => {
              const spy = window as unknown as { scans: number; changes: number; marks: string[] };
              return [spy.scans, spy.changes, spy.marks.length];
            }),
          ),
        );
      const capturedWith = async (guess: string) => {
        await widget.evaluate((text) => {
          document.getElementById("ad")!.textContent = text;
        }, guess);
        const before = await counts();
        const outcome = await withSecretMask(provider, page, (extra) =>
          page.screenshot(extra),
        ).then(
          () => "captured",
          (error: Error) => error.message,
        );
        const after = await counts();
        return {
          outcome,
          seen: after.map((row, frame) =>
            row.map((count, index) => count - before[frame]![index]!),
          ),
        };
      };
      const wrong = await capturedWith("Buy now");
      const right = await capturedWith(SECRET);
      expect(wrong.outcome).toBe("captured");
      expect(right.outcome).toMatch(/screenshot was not taken/u);
      expect(right.seen).toEqual(wrong.seen);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a page of another origin that frames the typed origin cannot tell whether that frame shows the typed value", async () => {
    const { provider } = await filled();
    try {
      // The framed page of the typed origin echoes the guess, so it is marked exactly when the guess is the value.
      const callsWhileCaptured = async (guess: string) => {
        await provider.open({ url: `${originB}/framer?q=${encodeURIComponent(guess)}` });
        const page = await pageOf(provider);
        await (await (await page.waitForSelector("#r")).contentFrame())?.waitForLoadState();
        const calls = () =>
          page.mainFrame().evaluate(() => (window as unknown as { calls: number }).calls);
        const before = await calls();
        await withSecretMask(provider, page, (extra) => page.screenshot(extra));
        return (await calls()) - before;
      };
      const wrong = await callsWhileCaptured("Buy now");
      const right = await callsWhileCaptured(SECRET);
      expect(right).toBe(wrong);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a page of another origin that frames the typed origin cannot tell when that frame drops the mark of the typed value", async () => {
    const { provider } = await filled();
    try {
      // The framed editor shows the guess and draws it again, unmarked, when it is marked: for the right guess only. The
      // page around it counts how often its own document is scanned and how often its built-ins are called.
      const capturedWith = async (guess: string) => {
        await provider.open({
          url: `${originB}/framer?page=editor&q=${encodeURIComponent(guess)}`,
        });
        const page = await pageOf(provider);
        await (await (await page.waitForSelector("#r")).contentFrame())?.waitForLoadState();
        const counts = () =>
          page.mainFrame().evaluate(() => {
            const spy = window as unknown as { scans: number; calls: number };
            return [spy.scans, spy.calls] as const;
          });
        const before = await counts();
        let captures = 0;
        const outcome = await withSecretMask(provider, page, async (extra) => {
          captures += 1;
          return page.screenshot(extra);
        }).then(
          () => "captured",
          (error: unknown) => error,
        );
        const after = await counts();
        return { outcome, captures, seen: after.map((count, index) => count - before[index]!) };
      };
      const wrong = await capturedWith("Buy now");
      const right = await capturedWith(SECRET);
      expect(wrong.outcome).toBe("captured");
      expect(right.outcome).toBeInstanceOf(PageChangedWhileMaskedError);
      expect(right.seen).toEqual(wrong.seen);
      expect([wrong.captures, right.captures]).toEqual([1, 1]);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a page of another origin that shows the value gets its result without a screenshot, which says why", async () => {
    const { provider } = await filled();
    try {
      const result = await provider.open({ url: `${originB}/shown`, includeScreenshot: true });
      expect(result["screenshot"]).toBeUndefined();
      expect(result["screenshotMediaOmitted"]).toBe(true);
      expect(result["screenshotMediaOmissionReason"]).toBe("secret_outside_origin");
      expect(JSON.stringify(result)).not.toContain("w8!pK");
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a frame that navigates to a page showing the value between the read and the capture never reaches the pixels unmasked", async () => {
    const { provider, page } = await filled();
    try {
      // On the first capture only, the other-origin frame moves to a page of the typed origin that shows the value:
      // that page was never read or marked, so those pixels are dropped and the page is read and captured again.
      const framed = page.locator("#f").contentFrame();
      const marksAtCapture: number[] = [];
      const pixels = await withSecretMask(provider, page, async (extra) => {
        if (marksAtCapture.length === 0) await moveFrame(page, `${originA}/shown`);
        marksAtCapture.push(await framed.locator(`[${MASK}]`).count());
        return page.screenshot(extra);
      });
      expect(marksAtCapture).toEqual([0, 1]);
      expect(pixels.byteLength).toBeGreaterThan(0);
      expect(await framed.locator(`[${MASK}]`).count()).toBe(0);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a frame that is added and removed again during the capture never reaches the pixels unmasked", async () => {
    const { provider, page } = await filled();
    try {
      // On the first capture only, a frame of the typed origin that shows the value is added, captured and removed again,
      // so the frames are the same before and after: those pixels are dropped and the page is captured again.
      const shots: number[] = [];
      const pixels = await withSecretMask(provider, page, async (extra) => {
        if (shots.length === 0) {
          await page.evaluate(
            (src) =>
              new Promise<void>((resolve) => {
                const frame = document.createElement("iframe");
                frame.id = "t";
                frame.src = src;
                frame.onload = () => resolve();
                document.body.append(frame);
              }),
            `${originA}/shown`,
          );
          const framed = page.locator("#t").contentFrame();
          shots.push(
            (await framed.locator("#who").count()) - (await framed.locator(`[${MASK}]`).count()),
          );
          const shot = await page.screenshot(extra);
          await page.evaluate(() => document.getElementById("t")?.remove());
          return shot;
        }
        shots.push(await page.locator("#t").count());
        return page.screenshot(extra);
      });
      expect(shots).toEqual([1, 0]);
      expect(pixels.byteLength).toBeGreaterThan(0);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a page that keeps navigating a frame during every capture gets no pixels", async () => {
    const { provider, page } = await filled();
    try {
      let captures = 0;
      const outcome = await withSecretMask(provider, page, async (extra) => {
        captures += 1;
        await moveFrame(page, `${originA}/shown?${captures}`);
        return page.screenshot(extra);
      }).then(
        () => "captured",
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(PageChangedWhileMaskedError);
      expect(captures).toBe(2);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a tool result whose page keeps changing during the capture carries no screenshot, and says why", async () => {
    const { provider, page } = await filled();
    try {
      // Every capture, viewport and full-page context alike, first moves a frame to a page that shows the value.
      const screenshot = page.screenshot.bind(page);
      let moves = 0;
      (page as unknown as { screenshot: Page["screenshot"] }).screenshot = async (options) => {
        moves += 1;
        await moveFrame(page, `${originA}/shown?${moves}`);
        return screenshot(options);
      };
      const result = await provider.open({ url: `${originA}/login`, includeScreenshot: true });
      expect(result["screenshot"]).toBeUndefined();
      expect(result["screenshotMediaOmitted"]).toBe(true);
      expect(result["screenshotMediaOmissionReason"]).toBe("page_changed");
      expect(JSON.stringify(result)).not.toContain("w8!pK");
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a page of the typed origin that moves to another of its pages while it is read is read again and masked, not refused", async () => {
    const { provider, page } = await filled();
    try {
      // The page's texts (its echo of the field) are handed out, and then the page moves to another page of the same
      // origin that shows the value.
      const main = page.mainFrame() as unknown as { evaluateHandle: Frame["evaluateHandle"] };
      const evaluateHandle = main.evaluateHandle.bind(main);
      let reads = 0;
      let moved = false;
      main.evaluateHandle = (async (...args: Parameters<Frame["evaluateHandle"]>) => {
        const handle = await evaluateHandle(...args);
        reads += 1;
        if (reads === 1) {
          const evaluate = handle.evaluate.bind(handle);
          (handle as unknown as { evaluate: typeof evaluate }).evaluate = (async (
            ...rest: Parameters<typeof evaluate>
          ) => {
            const texts = await evaluate(...rest);
            if (!moved) {
              moved = true;
              await page.goto(`${originA}/shown`);
            }
            return texts;
          }) as typeof evaluate;
        }
        return handle;
      }) as Frame["evaluateHandle"];
      let marked = 0;
      const outcome = await withSecretMask(provider, page, async (extra) => {
        marked = await page.locator(`[${MASK}]`).count();
        return page.screenshot(extra);
      }).then(
        () => "captured",
        (error: Error) => error.message,
      );
      expect(outcome).toBe("captured");
      expect(reads).toBe(2);
      expect(marked).toBe(1);
    } finally {
      await provider.close();
    }
  }, 60_000);

  for (const refusal of ["throws", "does nothing", "does nothing and says it did"] as const) {
    it(`a page of the typed origin that ${refusal} when its element is marked, and does not change, gets no pixels`, async () => {
      const { provider, page } = await filled();
      try {
        // The page's own script stands in for setAttribute: the field and its echo show the value and cannot be marked.
        await page.evaluate(
          ([mark, answer]) => {
            const has = Element.prototype.hasAttribute;
            if (answer === "does nothing and says it did")
              Element.prototype.hasAttribute = function (this: Element, name: string) {
                return name === mark || has.call(this, name);
              };
            const set = Element.prototype.setAttribute;
            Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
              if (name !== mark) return set.call(this, name, value);
              if (answer === "throws") throw new Error("not on this page");
            };
          },
          [MASK, refusal] as const,
        );
        const url = page.url();
        let captures = 0;
        const outcome = await withSecretMask(provider, page, async (extra) => {
          captures += 1;
          return page.screenshot(extra);
        }).then(
          () => "captured",
          (error: unknown) => error,
        );
        expect(outcome).toBeInstanceOf(PageChangedWhileMaskedError);
        expect(captures).toBe(1);
        expect(page.url()).toBe(url);
        // The tool result carries no image either, and says why.
        const result = await typeSecret(provider, {
          name: "site_password",
          target: { label: "Token" },
          includeScreenshot: true,
        });
        expect(result["screenshot"]).toBeUndefined();
        expect(result["screenshotMediaOmissionReason"]).toBe("page_changed");
      } finally {
        await provider.close();
      }
    }, 60_000);
  }

  it("an element that replaces a masked one before the capture never reaches the pixels unmasked", async () => {
    const { provider, page } = await filled();
    try {
      // The page draws its echo again as a new element, which was never marked: those pixels are dropped.
      const marksAtCapture: number[] = [];
      const outcome = await withSecretMask(provider, page, async (extra) => {
        await page.evaluate(() => {
          const echo = document.getElementById("echo")!;
          const next = document.createElement("div");
          next.id = "echo";
          next.textContent = echo.textContent;
          echo.replaceWith(next);
        });
        marksAtCapture.push(await page.locator(`#echo[${MASK}]`).count());
        return page.screenshot(extra);
      }).then(
        () => "captured",
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(PageChangedWhileMaskedError);
      expect(marksAtCapture).toEqual([0]);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a frame of another origin that holds the value only in text it never draws does not stop the screenshot", async () => {
    const { provider } = await filled();
    try {
      const hidden = await provider.open({ url: `${originB}/inline`, includeScreenshot: true });
      expect(typeof hidden["screenshot"]).toBe("string");
      expect(hidden["screenshotMediaOmitted"]).toBeUndefined();
      // A style sheet has no box, but a rule in it can draw its text: it is read, and the screenshot is withheld.
      const styled = await provider.open({ url: `${originB}/styled`, includeScreenshot: true });
      expect(styled["screenshot"]).toBeUndefined();
      expect(styled["screenshotMediaOmissionReason"]).toBe("secret_outside_origin");
      // A script the page displays is on screen: its text is read, and the screenshot is withheld.
      for (const display of ["block", "contents"]) {
        const drawn = await provider.open({
          url: `${originB}/inline?drawn=${display}`,
          includeScreenshot: true,
        });
        expect(drawn["screenshot"]).toBeUndefined();
        expect(drawn["screenshotMediaOmissionReason"]).toBe("secret_outside_origin");
      }
    } finally {
      await provider.close();
    }
  }, 60_000);
});
