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
  ({ frames: () => frames.map((entry) => entry.frame) }) as unknown as Page;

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
    it(`refuses the capture, with nothing marked, when ${label} shows the value`, async () => {
      const sent: unknown[] = [];
      const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], sent);
      const other = fakeFrame(url, [["guess"], [SECRET]], sent);
      let captured = false;
      const outcome = withSecretMask(ownerWithSecret(ORIGIN), pageOf(top, other), async () => {
        captured = true;
      });
      await expect(outcome).rejects.toThrow(/screenshot was not taken/u);
      expect(captured).toBe(false);
      for (const element of [...top.elements, ...other.elements]) expect(element.ever.size).toBe(0);
      expect(leaked(sent)).toEqual([]);
    });
  }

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
