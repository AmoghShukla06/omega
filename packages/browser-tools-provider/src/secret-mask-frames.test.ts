import type { Page } from "playwright";
import { describe, expect, it } from "vitest";

import { configureSecrets, rememberSecret, withSecretMask } from "./secret-by-name.js";

/** Made-up value: no real credential, with characters that change under URL and HTML encoding. */
const SECRET = `Hx4&"r+t w8!pK`;
const ORIGIN = "https://site.test";
const SPELLINGS = [
  SECRET,
  encodeURIComponent(SECRET),
  SECRET.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;"),
];

/** A frame that shows `texts` (one list per element) and records every argument and selector the provider sends it. */
function fakeFrame(url: string, texts: string[][], sent: unknown[]) {
  const elements = texts.map(() => {
    const marks = new Set<string>();
    const ever = new Set<string>();
    return {
      marks,
      ever,
      setAttribute: (name: string) => {
        marks.add(name);
        ever.add(name);
      },
      removeAttribute: (name: string) => {
        marks.delete(name);
      },
    };
  });
  const found = { elements, texts };
  const handle = {
    evaluate: async (script: (value: unknown, arg: unknown) => unknown, arg?: unknown) => {
      sent.push(arg);
      return script(found, arg);
    },
    dispose: async () => undefined,
  };
  const frame = {
    url: () => url,
    evaluate: async (_script: unknown, arg?: unknown) => {
      sent.push(arg);
      return 0;
    },
    evaluateHandle: async (_script: unknown, arg?: unknown) => {
      sent.push(arg);
      return handle;
    },
    locator: (selector: string) => {
      sent.push(selector);
      return { selector };
    },
  };
  return { frame, elements };
}

function ownerWithSecret(...origins: Array<string | undefined>): object {
  const owner = {};
  configureSecrets(owner, { secretResolver: () => "unused" });
  for (const origin of origins) rememberSecret(owner, "site_password", SECRET, origin);
  return owner;
}

/** Every string in what was sent, at any depth. */
const stringsIn = (node: unknown): string[] =>
  typeof node === "string"
    ? [node]
    : node !== null && typeof node === "object"
      ? Object.values(node).flatMap(stringsIn)
      : [];
const leaked = (sent: unknown[]): string[] =>
  stringsIn(sent).filter((text) => SPELLINGS.some((spelling) => text.includes(spelling)));

const pageOf = (...frames: Array<ReturnType<typeof fakeFrame>>): Page =>
  ({
    frames: () => frames.map((entry) => entry.frame),
    mainFrame: () => frames[0]?.frame,
  }) as unknown as Page;

describe("withSecretMask keeps remembered values out of the page", () => {
  it("sends no spelling of the value to any frame, and masks the echo on the origin it was typed on", async () => {
    const sent: unknown[] = [];
    const top = fakeFrame(`${ORIGIN}/login`, [[SECRET], ["Welcome"], [`echo ${SECRET}`]], sent);
    const ad = fakeFrame("https://ads.test/w", [["Buy now"]], sent);
    let during: boolean[] = [];
    const result = await withSecretMask(ownerWithSecret(ORIGIN), pageOf(top, ad), async (extra) => {
      during = top.elements.map((element) => element.marks.size > 0);
      return extra.mask?.length ?? 0;
    });
    expect(leaked(sent)).toEqual([]);
    expect(result).toBe(1);
    expect(during).toEqual([true, false, true]);
    expect(top.elements.every((element) => element.marks.size === 0)).toBe(true);
    expect(ad.elements.every((element) => element.ever.size === 0)).toBe(true);
  });

  for (const [label, url] of [
    ["another origin", "https://ads.test/w"],
    ["a frame with no http origin", "about:blank"],
  ] as const) {
    it(`withholds the pixels when ${label} shows the value, after reading, marking and capturing every frame as when it does not`, async () => {
      const run = async (shown: string) => {
        const sent: unknown[] = [];
        const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], sent);
        const other = fakeFrame(url, [["guess"], [shown]], sent);
        const later = fakeFrame("https://ads.test/later", [["Buy now"]], sent);
        let captured = 0;
        const outcome = await withSecretMask(
          ownerWithSecret(ORIGIN),
          pageOf(top, other, later),
          async (extra) => {
            captured += 1;
            return extra.mask?.length ?? 0;
          },
        ).then(
          (masks) => masks,
          (error: Error) => error.message,
        );
        const marks = [top, other, later].map((frame) =>
          frame.elements.map((element) => element.ever.size),
        );
        return { sent, captured, marks, outcome };
      };
      const control = await run("Buy now");
      const shown = await run(SECRET);
      expect(control.outcome).toBe(1);
      expect(shown.outcome).toMatch(/screenshot was not taken/u);
      expect(leaked(shown.sent)).toEqual([]);
      // What every frame is sent, and which of its elements are marked, does not depend on what the other frame shows.
      expect({ ...shown, outcome: undefined }).toEqual({ ...control, outcome: undefined });
      expect(shown.marks).toEqual([[1], [0, 0], [0]]);
    });
  }

  it("withholds the pixels with nothing marked when a frame navigated to the typed origin while it was read", async () => {
    const shown = fakeFrame("https://ads.test/w", [[SECRET]], []);
    // The frame's texts come from the other origin's page; its address changes once they are read.
    let url = "https://ads.test/w";
    const read = shown.frame.evaluateHandle;
    shown.frame.url = () => url;
    shown.frame.evaluateHandle = async (script, arg) => {
      const handle = await read(script, arg);
      url = `${ORIGIN}/account`;
      return handle;
    };
    await expect(
      withSecretMask(ownerWithSecret(ORIGIN), pageOf(shown), async () => undefined),
    ).rejects.toThrow(/screenshot was not taken/u);
    expect(shown.elements[0]?.ever.size).toBe(0);
  });

  it("masks every capture through the main frame, so a frame cannot tell whether another one shows the value", async () => {
    // Playwright clears its highlights in every frame around a masked capture only: an unmasked capture would tell an
    // attacker's top page that the typed origin it frames echoed the right guess.
    const run = async (guess: string) => {
      const sent: unknown[] = [];
      const top = fakeFrame("https://attacker.test/", [["Search results"]], sent);
      const framed = fakeFrame(`${ORIGIN}/search`, [[`You searched ${guess}`]], []);
      const masks = await withSecretMask(
        ownerWithSecret(ORIGIN),
        pageOf(top, framed),
        async (extra) =>
          (extra.mask ?? []).map(
            (locator) => (locator as unknown as { selector: string }).selector,
          ),
      );
      return { sent, masks };
    };
    const wrong = await run("Buy now");
    const right = await run(SECRET);
    expect(wrong.masks).toEqual(["[data-omega-secret-mask]"]);
    expect(right.masks).toEqual(["[data-omega-secret-mask]", "[data-omega-secret-mask]"]);
    expect(right.sent).toEqual(wrong.sent);
  });

  it("masks a value typed on two origins in a frame of either one", async () => {
    for (const origin of [ORIGIN, "https://other.test"]) {
      const top = fakeFrame(`${origin}/login`, [[SECRET]], []);
      const masks = await withSecretMask(
        ownerWithSecret(ORIGIN, "https://other.test"),
        pageOf(top),
        async (extra) => extra.mask?.length ?? 0,
      );
      expect(masks).toBe(1);
      expect(top.elements[0]?.ever.size).toBe(1);
    }
  });

  it("refuses the capture when a value remembered without an origin is shown", async () => {
    const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
    await expect(
      withSecretMask(ownerWithSecret(undefined), pageOf(top), async () => undefined),
    ).rejects.toThrow(/screenshot was not taken/u);
    expect(top.elements[0]?.ever.size).toBe(0);
  });
});
