import type { Page } from "playwright";
import { describe, expect, it } from "vitest";

import {
  configureSecrets,
  PageChangedWhileMaskedError,
  rememberSecret,
  SecretShownElsewhereError,
  withSecretMask,
} from "./secret-by-name.js";

/** Made-up value: no real credential, with characters that change under URL and HTML encoding. */
const SECRET = `Hx4&"r+t w8!pK`;
const ORIGIN = "https://site.test";
const SPELLINGS = [
  SECRET,
  encodeURIComponent(SECRET),
  SECRET.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;"),
];

/** `texts` packed as a frame hands them out: one string, and per element its count of texts and then their lengths. */
const packed = (texts: string[][]) => ({
  text: texts.flat().join(""),
  sizes: texts.flatMap((own) => [own.length, ...own.map((text) => text.length)]).join(","),
});

/**
 * A frame that shows `texts` (one list per element) and records every argument and selector the provider sends it.
 * `navigate` makes every handle read so far fail, as a new document does.
 */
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
  const state = { url, texts };
  const deaths: Array<() => void> = [];
  const handle = () => {
    const found = { elements, packed: packed(state.texts) };
    let alive = true;
    const dead = () => {
      alive = false;
    };
    deaths.push(dead);
    return {
      evaluate: async (script: (value: unknown, arg: unknown) => unknown, arg?: unknown) => {
        sent.push(arg);
        if (!alive) throw new Error("Execution context was destroyed");
        return script(found, arg);
      },
      dispose: async () => undefined,
    };
  };
  /** A new document: every handle read so far stops working, and the frame shows `next` with `nextTexts`. */
  const navigate = (next: string, nextTexts: string[][] = state.texts) => {
    for (const dead of deaths.splice(0)) dead();
    state.url = next;
    state.texts = nextTexts;
  };
  /** The same document at another address, as `history.pushState` or a fragment change does. */
  const moveTo = (next: string) => {
    state.url = next;
  };
  const frame = {
    url: () => state.url,
    isDetached: () => false,
    waitForLoadState: async () => undefined,
    evaluate: async (_script: unknown, arg?: unknown) => {
      sent.push(arg);
      return 0;
    },
    evaluateHandle: async (_script: unknown, arg?: unknown) => {
      sent.push(arg);
      return handle();
    },
    locator: (selector: string) => {
      sent.push(selector);
      return { selector, count: async () => elements.filter(({ marks }) => marks.size > 0).length };
    },
  };
  return { frame, elements, navigate, moveTo };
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

/** The frame events a page sends while its listeners are on; `emit` sends one as Playwright does. */
function frameEvents() {
  const listeners = new Map<string, Set<() => void>>();
  const events = {
    on(name: string, listener: () => void) {
      listeners.set(name, (listeners.get(name) ?? new Set()).add(listener));
      return events;
    },
    off(name: string, listener: () => void) {
      listeners.get(name)?.delete(listener);
      return events;
    },
    emit(name: string) {
      for (const listener of listeners.get(name) ?? []) listener();
    },
  };
  return events;
}

const pageOf = (
  ...frames: Array<ReturnType<typeof fakeFrame>>
): Page & { emit(name: string): void } =>
  ({
    ...frameEvents(),
    frames: () => frames.map((entry) => entry.frame),
    mainFrame: () => frames[0]?.frame,
  }) as unknown as Page & { emit(name: string): void };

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

  it("reads a frame again when it navigated while it was read, and masks what its new page shows", async () => {
    const shown = fakeFrame("https://ads.test/w", [[SECRET]], []);
    // The first read hands out the other origin's texts, and the frame lands on the typed origin once they are read.
    const read = shown.frame.evaluateHandle;
    let reads = 0;
    shown.frame.evaluateHandle = async (script, arg) => {
      const handle = await read(script, arg);
      reads += 1;
      if (reads === 1) shown.navigate(`${ORIGIN}/account`);
      return handle;
    };
    let during: boolean[] = [];
    const masks = await withSecretMask(ownerWithSecret(ORIGIN), pageOf(shown), async (extra) => {
      during = shown.elements.map((element) => element.marks.size > 0);
      return extra.mask?.length ?? 0;
    });
    expect(reads).toBe(2);
    expect(masks).toBe(1);
    expect(during).toEqual([true]);
    expect(shown.elements[0]?.marks.size).toBe(0);
  });

  it("refuses the capture, with nothing marked, when a frame navigates every time it is read", async () => {
    const shown = fakeFrame("https://ads.test/w", [[SECRET]], []);
    const read = shown.frame.evaluateHandle;
    let reads = 0;
    shown.frame.evaluateHandle = async (script, arg) => {
      const handle = await read(script, arg);
      reads += 1;
      shown.navigate(`${ORIGIN}/account?${reads}`);
      return handle;
    };
    let captured = 0;
    const outcome = withSecretMask(ownerWithSecret(ORIGIN), pageOf(shown), async () => {
      captured += 1;
    });
    await expect(outcome).rejects.toBeInstanceOf(PageChangedWhileMaskedError);
    await expect(outcome).rejects.toThrow(/screenshot was not taken: the page changed/u);
    expect(captured).toBe(0);
    expect(shown.elements[0]?.ever.size).toBe(0);
  });

  it("refuses the capture, with nothing captured, when a frame that is still on the page cannot be read on either pass", async () => {
    // A frame that reloads at the same address while it is read: its handle stops working and its address is unchanged.
    const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
    const other = fakeFrame("https://ads.test/w", [["Buy now"]], []);
    other.frame.evaluateHandle = async () => {
      throw new Error("Execution context was destroyed");
    };
    let captured = 0;
    await expect(
      withSecretMask(ownerWithSecret(ORIGIN), pageOf(top, other), async () => {
        captured += 1;
      }),
    ).rejects.toBeInstanceOf(PageChangedWhileMaskedError);
    expect(captured).toBe(0);
    expect(top.elements[0]?.ever.size).toBe(0);
  });

  it("refuses the capture, with nothing captured, when the texts a frame hands out are not well formed", async () => {
    const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
    top.frame.evaluateHandle = async () => ({
      evaluate: async () => ({ text: SECRET, sizes: "1,4" }),
      dispose: async () => undefined,
    });
    let captured = 0;
    await expect(
      withSecretMask(ownerWithSecret(ORIGIN), pageOf(top), async () => (captured += 1)),
    ).rejects.toBeInstanceOf(PageChangedWhileMaskedError);
    expect(captured).toBe(0);
  });

  for (const [label, refuse] of [
    [
      "throws",
      () => {
        throw new Error("The page will not have this element marked");
      },
    ],
    ["does nothing", () => undefined],
  ] as const) {
    it(`never returns pixels when a frame that did not change ${label} as its element is marked`, async () => {
      // The frame is the page that was read, at the same address, with a handle that still works: only the mark failed.
      const top = fakeFrame(`${ORIGIN}/login`, [["Signed in as " + SECRET]], []);
      top.elements[0]!.setAttribute = refuse;
      let captured = 0;
      const outcome = withSecretMask(ownerWithSecret(ORIGIN), pageOf(top), async () => {
        captured += 1;
        return "pixels";
      });
      await expect(outcome).rejects.toBeInstanceOf(PageChangedWhileMaskedError);
      // Captured once, like any page that did not change, and that capture is dropped.
      expect(captured).toBe(1);
      expect(top.frame.url()).toBe(`${ORIGIN}/login`);
    });
  }

  it("captures again, masked, when a mark failed because the frame reloaded", async () => {
    const top = fakeFrame(`${ORIGIN}/login`, [["Signed in as " + SECRET]], []);
    const element = top.elements[0]!;
    const mark = element.setAttribute;
    let tries = 0;
    element.setAttribute = (name: string) => {
      tries += 1;
      if (tries > 1) return mark(name);
      top.navigate(top.frame.url());
      throw new Error("Execution context was destroyed");
    };
    const marksAtCapture: number[] = [];
    const pixels = await withSecretMask(ownerWithSecret(ORIGIN), pageOf(top), async () => {
      marksAtCapture.push(element.marks.size);
      return "pixels";
    });
    expect(pixels).toBe("pixels");
    expect(marksAtCapture).toEqual([0, 1]);
    expect(element.marks.size).toBe(0);
  });

  it("drops the pixels, with no second capture, when a page takes a mark off before the capture is checked", async () => {
    const top = fakeFrame(`${ORIGIN}/login`, [["Signed in as " + SECRET]], []);
    const element = top.elements[0]!;
    let captured = 0;
    await expect(
      withSecretMask(ownerWithSecret(ORIGIN), pageOf(top), async () => {
        captured += 1;
        element.marks.clear();
        return "pixels";
      }),
    ).rejects.toBeInstanceOf(PageChangedWhileMaskedError);
    expect(captured).toBe(1);
  });

  for (const [label, drop] of [
    ["refuses its marks", "mark"],
    ["drops its marks during the capture", "capture"],
  ] as const) {
    it(`a frame that ${label} is captured as often as one that shows a wrong guess`, async () => {
      // Only a frame that shows the value is marked, so a second capture for a lost mark would tell the page that frames
      // the typed origin that its guess was right.
      const run = async (guess: string) => {
        const sent: unknown[] = [];
        const top = fakeFrame("https://attacker.test/", [["Search results"]], sent);
        const framed = fakeFrame(`${ORIGIN}/editor`, [[`You searched ${guess}`]], []);
        const element = framed.elements[0]!;
        if (drop === "mark") element.setAttribute = () => undefined;
        let captured = 0;
        const outcome = await withSecretMask(
          ownerWithSecret(ORIGIN),
          pageOf(top, framed),
          async () => {
            captured += 1;
            element.marks.clear();
            return "pixels";
          },
        ).catch((error: unknown) => error);
        return { sent, captured, outcome };
      };
      const wrong = await run("Buy now");
      const right = await run(SECRET);
      expect(wrong.outcome).toBe("pixels");
      expect(right.outcome).toBeInstanceOf(PageChangedWhileMaskedError);
      expect([wrong.captured, right.captured]).toEqual([1, 1]);
      expect(right.sent).toEqual(wrong.sent);
    });
  }

  it("leaves out a frame that was removed from the page while it was read", async () => {
    const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
    const gone = fakeFrame("https://ads.test/w", [[SECRET]], []);
    gone.frame.evaluateHandle = async () => {
      throw new Error("Frame was detached");
    };
    gone.frame.isDetached = () => true;
    const masks = await withSecretMask(
      ownerWithSecret(ORIGIN),
      pageOf(top, gone),
      async (extra) => extra.mask?.length ?? 0,
    );
    expect(masks).toBe(1);
  });

  for (const [label, change] of [
    ["reloads", (frame: ReturnType<typeof fakeFrame>) => frame.navigate(frame.frame.url())],
    [
      "navigates",
      (frame: ReturnType<typeof fakeFrame>, n: number) => frame.navigate(`${ORIGIN}/account?${n}`),
    ],
    [
      "changes its address in place",
      (frame: ReturnType<typeof fakeFrame>, n: number) => frame.moveTo(`${frame.frame.url()}#${n}`),
    ],
  ] as const) {
    it(`drops the pixels and captures again when a frame ${label} during the capture`, async () => {
      const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
      const other = fakeFrame("https://ads.test/w", [["Buy now"]], []);
      let captured = 0;
      const pixels = await withSecretMask(ownerWithSecret(ORIGIN), pageOf(top, other), async () => {
        captured += 1;
        if (captured === 1) change(top, captured);
        return `capture ${captured}`;
      });
      expect(pixels).toBe("capture 2");
      expect(top.elements[0]?.marks.size).toBe(0);
    });

    it(`refuses the capture when a frame ${label} during the capture on the retry too`, async () => {
      const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
      const other = fakeFrame("https://ads.test/w", [["Buy now"]], []);
      let captured = 0;
      await expect(
        withSecretMask(ownerWithSecret(ORIGIN), pageOf(top, other), async () => {
          captured += 1;
          change(other, captured);
          return `capture ${captured}`;
        }),
      ).rejects.toBeInstanceOf(PageChangedWhileMaskedError);
      expect(captured).toBe(2);
    });
  }

  it("drops the pixels and captures again when a frame appears or goes away during the capture", async () => {
    for (const change of ["appears", "goes away"] as const) {
      const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
      const ad = fakeFrame("https://ads.test/w", [["Buy now"]], []);
      const frames = change === "appears" ? [top] : [top, ad];
      const page = {
        ...frameEvents(),
        frames: () => frames.map((entry) => entry.frame),
        mainFrame: () => top.frame,
      } as unknown as Page;
      let captured = 0;
      const pixels = await withSecretMask(ownerWithSecret(ORIGIN), page, async () => {
        captured += 1;
        if (captured === 1) {
          if (change === "appears") frames.push(ad);
          else frames.pop();
        }
        return `capture ${captured}`;
      });
      expect(pixels).toBe("capture 2");
    }
  });

  it("drops the pixels and captures again when a frame appears and goes away again during the capture", async () => {
    // The frames are the same before and after the capture, but a frame that was never read was on the page while the
    // pixels were taken.
    for (const event of ["frameattached", "framenavigated", "framedetached"]) {
      const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
      const page = pageOf(top);
      let captured = 0;
      const pixels = await withSecretMask(ownerWithSecret(ORIGIN), page, async () => {
        captured += 1;
        if (captured === 1) page.emit(event);
        return `capture ${captured}`;
      });
      expect(pixels).toBe("capture 2");
    }
  });

  it("refuses the capture when frames keep appearing during every capture", async () => {
    const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
    const page = pageOf(top);
    let captured = 0;
    await expect(
      withSecretMask(ownerWithSecret(ORIGIN), page, async () => {
        captured += 1;
        page.emit("frameattached");
        page.emit("framedetached");
      }),
    ).rejects.toBeInstanceOf(PageChangedWhileMaskedError);
    expect(captured).toBe(2);
  });

  it("a page change is found the same way whether or not a frame shows the value", async () => {
    // A frame of another origin that reloads during the capture sees the same reads and captures for a wrong guess and
    // the right one: the check after the capture looks at addresses and handles, never at what a frame showed.
    const run = async (guess: string) => {
      const sent: unknown[] = [];
      const top = fakeFrame("https://attacker.test/", [["Search results"]], sent);
      const framed = fakeFrame(`${ORIGIN}/search`, [[`You searched ${guess}`]], []);
      let captured = 0;
      const outcome = await withSecretMask(
        ownerWithSecret(ORIGIN),
        pageOf(top, framed),
        async () => {
          captured += 1;
          if (captured === 1) top.navigate("https://attacker.test/");
          return captured;
        },
      );
      return { sent, outcome };
    };
    const wrong = await run("Buy now");
    const right = await run(SECRET);
    expect(wrong.outcome).toBe(2);
    expect(right.outcome).toBe(2);
    expect(right.sent).toEqual(wrong.sent);
  });

  it("still refuses with the reason that a value is shown elsewhere when the page did not change", async () => {
    const top = fakeFrame(`${ORIGIN}/login`, [[SECRET]], []);
    const other = fakeFrame("https://ads.test/w", [[SECRET]], []);
    await expect(
      withSecretMask(ownerWithSecret(ORIGIN), pageOf(top, other), async () => undefined),
    ).rejects.toBeInstanceOf(SecretShownElsewhereError);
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
