// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { credentialSafeUrlOriginAndPath } from "./credential-safe-url.js";
import { credentialSafeAccessibilitySnapshot, sanitizeCredentialSafeHtml } from "./index.js";
import { collectBrowserDomQuery, normalizeBrowserDomQueryInput } from "./dom-query.js";
import {
  OMEGA_BROWSER_LINKS_MAX_LINKS,
  collectBrowserSiteLinks,
} from "./site-links.js";

/**
 * GATE-CMP-023. One vector table, run against EVERY surface that hands a URL to a model, because
 * the defect was a weakness in the shared rule rather than in any one surface: a raw href that the
 * URL parser cannot read as an absolute URL used to be resolved against the page, which turns an
 * authority into a PATH and keeps `user:password` in front of the model.
 */
export const CREDENTIAL_SAFE_URL_PAGE = "http://127.0.0.1:4173/admin/reports/";

type Vector = {
  readonly name: string;
  readonly href: string;
  /** `undefined` = the value is not projectable and the whole link must be dropped. */
  readonly projected: string | undefined;
};

export const CREDENTIAL_SAFE_URL_VECTORS: readonly Vector[] = [
  // The four shapes the GATE-CMP-007 verifier filed as GATE-CMP-023, measured live.
  {
    name: "leading quote",
    href: '"https://user:password@evil.test/q/?token=do-not-leak',
    projected: undefined,
  },
  {
    name: "doubled quote",
    href: '""https://user:password@evil.test/q/?token=do-not-leak',
    projected: undefined,
  },
  { name: "backslash prefix", href: "\\https://user:password@evil.test/q/", projected: undefined },
  { name: "quoted non-URL word", href: '"orders"', projected: undefined },

  // The same defect reached by routes the filed four do not cover.
  { name: "percent-encoded quote", href: "%22https://user:password@evil.test/q/", projected: undefined },
  { name: "path-absolute absolute URL", href: "/https://user:password@evil.test/q/", projected: undefined },
  { name: "dot-slash absolute URL", href: "./https://user:password@evil.test/q/", projected: undefined },
  { name: "dot-dot absolute URL", href: "../https://user:password@evil.test/q/", projected: undefined },
  {
    name: "percent-encoded scheme colon",
    href: "/%22https%3A//user:password@evil.test/q/",
    projected: undefined,
  },

  // Absolute URLs: the parser read the authority AS an authority, so origin already drops userinfo.
  {
    name: "absolute with userinfo, query and fragment",
    href: "https://user:password@evil.test/q/?token=do-not-leak#private",
    projected: "https://evil.test/q/",
  },
  { name: "single-slash scheme", href: "https:/user:password@evil.test/q", projected: "https://evil.test/q" },
  { name: "protocol-relative with userinfo", href: "//user:password@evil.test/q/", projected: "http://evil.test/q/" },
  { name: "mailto", href: "mailto:owner@example.test?subject=do-not-leak", projected: undefined },
  { name: "javascript", href: "javascript:alert(1)", projected: undefined },

  // Relative references that must KEEP working -- refusing these would gut every internal link.
  {
    name: "path-absolute with token query",
    href: "/account/reset?token=do-not-leak",
    projected: "http://127.0.0.1:4173/account/reset",
  },
  { name: "path-noscheme", href: "orders/", projected: "http://127.0.0.1:4173/admin/reports/orders/" },
  { name: "colon after the first segment", href: "/wiki/Main: Page", projected: "http://127.0.0.1:4173/wiki/Main:%20Page" },
  { name: "at-handle path", href: "/@alice", projected: "http://127.0.0.1:4173/@alice" },
  { name: "non-ASCII path", href: "/caf\u00e9/", projected: "http://127.0.0.1:4173/caf%C3%A9/" },
  { name: "absolute URL inside the query", href: "/out?url=https://evil.test/", projected: "http://127.0.0.1:4173/out" },
  { name: "trailing newline", href: "/orders\n", projected: "http://127.0.0.1:4173/orders" },
] as const;

/** Nothing a page can smuggle may survive: no credential pair, no query value. */
const LEAK = /do-not-leak|user:password/u;

describe("credentialSafeUrlOriginAndPath", () => {
  for (const vector of CREDENTIAL_SAFE_URL_VECTORS) {
    it(`projects ${vector.name}`, () => {
      expect(credentialSafeUrlOriginAndPath(vector.href, CREDENTIAL_SAFE_URL_PAGE)).toBe(vector.projected);
    });
  }

  it("refuses a relative reference when there is no base to resolve it against", () => {
    expect(credentialSafeUrlOriginAndPath("/account/reset?token=do-not-leak")).toBeUndefined();
    expect(credentialSafeUrlOriginAndPath("orders/")).toBeUndefined();
  });

  it("stays self-contained, so the page realm gets the SAME implementation and not a fifth copy", () => {
    // This is the mechanism index.ts uses in `evaluateWithUrlProjection`: the helper's own source is
    // composed into the program Playwright evaluates in the page, where module bindings do not
    // exist. The moment this function references anything outside its own body, this throws.
    const composed = new Function(
      "input",
      `const projectUrl = ${credentialSafeUrlOriginAndPath.toString()};\nreturn projectUrl(input.value, input.base);`
    ) as (input: { value: string; base: string }) => string | undefined;
    for (const vector of CREDENTIAL_SAFE_URL_VECTORS) {
      expect(composed({ value: vector.href, base: CREDENTIAL_SAFE_URL_PAGE })).toBe(vector.projected);
    }
  });

  it("reads a very long value in step with its length", () => {
    const long = 200_000;
    for (const [value, projected] of [
      [`a${" ".repeat(long)}b`, `http://127.0.0.1:4173/a${"%20".repeat(long)}b`],
      [`/a${":".repeat(long)}`, `http://127.0.0.1:4173/a${":".repeat(long)}`],
      [`/a${":".repeat(long)}@`, undefined]
    ] as const) {
      costsLessThanReading(value, 500, () => {
        expect(credentialSafeUrlOriginAndPath(value, "http://127.0.0.1:4173/") === projected).toBe(true);
      });
    }
  });

  it("drops the blanks at both ends that the URL parser drops, and only those", () => {
    expect(credentialSafeUrlOriginAndPath("\u0000 \t/orders\u001f\r\n ", "http://127.0.0.1:4173/")).toBe("http://127.0.0.1:4173/orders");
    expect(credentialSafeUrlOriginAndPath("/orders\u00a0", "http://127.0.0.1:4173/")).toBe("http://127.0.0.1:4173/orders%C2%A0");
    expect(credentialSafeUrlOriginAndPath("/a@b:c", "http://127.0.0.1:4173/")).toBe("http://127.0.0.1:4173/a@b:c");
    expect(credentialSafeUrlOriginAndPath("/x/a:b@c", "http://127.0.0.1:4173/")).toBeUndefined();
  });
});

/** Runs `work` and expects it to take less time than reading `text` one character at a time, `passes` times over. */
function costsLessThanReading(text: string, passes: number, work: () => unknown): void {
  let seen = 0;
  const readFrom = performance.now();
  for (let pass = 0; pass < passes; pass += 1) for (let at = 0; at < text.length; at += 1) seen += text.charCodeAt(at);
  const reading = performance.now() - readFrom;
  expect(seen).toBeGreaterThan(0);
  const workFrom = performance.now();
  work();
  expect(performance.now() - workFrom).toBeLessThan(reading);
}

/**
 * Playwright YAML-quotes a property value whose raw text has leading/trailing space, a `": "`, a
 * `" #"`, a control character, or a leading `"` -- so the snapshot wire form of a vector is not
 * always its raw href. Reproducing that here is what makes the snapshot row comparable to the four
 * surfaces that read the raw attribute; the live test confirms the encoding against a real browser.
 */
function playwrightUrlProperty(href: string): string {
  return /^["\u0000-\u0020]|[\u0000-\u0020]$|: | #|[\u0000-\u001f]/u.test(href) ? JSON.stringify(href) : href;
}

describe("every model-facing surface shares the one projection", () => {
  let originalGetClientRects: typeof HTMLElement.prototype.getClientRects;

  beforeEach(() => {
    originalGetClientRects = HTMLElement.prototype.getClientRects;
    HTMLElement.prototype.getClientRects = function getClientRects() {
      return { length: 1 } as DOMRectList;
    };
  });

  afterEach(() => {
    HTMLElement.prototype.getClientRects = originalGetClientRects;
    document.documentElement.innerHTML = "<head></head><body></body>";
  });

  it("accessibilitySnapshot", () => {
    const lines = CREDENTIAL_SAFE_URL_VECTORS.map((vector, index) => [
      `- link "${vector.name}" [ref=e${index + 1}]:`,
      `  - /url: ${playwrightUrlProperty(vector.href)}`,
    ].join("\n"));
    const sanitized = credentialSafeAccessibilitySnapshot(lines.join("\n"), CREDENTIAL_SAFE_URL_PAGE);

    expect(sanitized).not.toMatch(LEAK);
    expect(sanitized.split("\n").filter((line) => line.includes("/url:")).map((line) => line.trim())).toEqual(
      CREDENTIAL_SAFE_URL_VECTORS
        .filter((vector) => vector.projected !== undefined)
        .map((vector) => `- /url: ${vector.projected ?? ""}`)
    );
  });

  it("htmlPreview", () => {
    const html = `<!doctype html><html><body>${CREDENTIAL_SAFE_URL_VECTORS
      .map((vector, index) => `<a id="v${index}" href="${vector.href.replace(/"/gu, "&quot;")}">${vector.name}</a>`)
      .join("")}</body></html>`;
    document.documentElement.innerHTML = `<head><base href="${CREDENTIAL_SAFE_URL_PAGE}"></head><body></body>`;
    const sanitized = sanitizeCredentialSafeHtml(html, credentialSafeUrlOriginAndPath);

    expect(sanitized).not.toMatch(LEAK);
    for (const [index, vector] of CREDENTIAL_SAFE_URL_VECTORS.entries()) {
      const anchor = new DOMParser().parseFromString(sanitized, "text/html").querySelector(`#v${index}`);
      expect(anchor?.getAttribute("href") ?? undefined, vector.name).toBe(vector.projected);
    }
  });

  it("browser_links", () => {
    document.documentElement.innerHTML = `<head><base href="${CREDENTIAL_SAFE_URL_PAGE}"></head><body>${
      CREDENTIAL_SAFE_URL_VECTORS
        .map((vector) => `<a href="${vector.href.replace(/"/gu, "&quot;")}">${vector.name}</a>`)
        .join("")
    }</body>`;
    const collection = collectBrowserSiteLinks(
      { containsAny: [], includeHidden: true, maxLinks: OMEGA_BROWSER_LINKS_MAX_LINKS },
      credentialSafeUrlOriginAndPath
    );

    expect(JSON.stringify(collection)).not.toMatch(LEAK);
    expect(collection.links.map((link) => link.label).sort()).toEqual(
      CREDENTIAL_SAFE_URL_VECTORS
        .filter((vector) => vector.projected !== undefined)
        .map((vector) => vector.name)
        .sort()
    );
  });

  it("browser_dom_query href", () => {
    document.documentElement.innerHTML = `<head><base href="${CREDENTIAL_SAFE_URL_PAGE}"></head><body>${
      CREDENTIAL_SAFE_URL_VECTORS
        .map((vector) => `<a href="${vector.href.replace(/"/gu, "&quot;")}">${vector.name}</a>`)
        .join("")
    }</body>`;
    const collection = collectBrowserDomQuery(
      normalizeBrowserDomQueryInput({ selector: "a", fields: [{ name: "href", source: "href" }] }),
      credentialSafeUrlOriginAndPath
    );

    expect(JSON.stringify(collection)).not.toMatch(LEAK);
    expect(collection.rows.flatMap((row) => row["href"] as string[])).toEqual(
      CREDENTIAL_SAFE_URL_VECTORS
        .filter((vector) => vector.projected !== undefined)
        .map((vector) => vector.projected)
    );
  });
});

/**
 * GATE-CMP-027 — the sanitizer's URL rule is on the VALUE, not on a list of attribute names.
 *
 * The defect: `urlAttributes` held five names and the loop `continue`d past everything else, so a
 * link's own authority, query and fragment reached the model verbatim through `srcset`, `ping`,
 * `cite`, `data`, `background` and `longdesc` — while the provider's own doc claimed origin and path
 * only. Adding six names would have repeated the enumeration mistake that cost three rounds on
 * GATE-CMP-023; these cases pin the general rule instead, including one attribute nobody has invented.
 */
describe("sanitizeCredentialSafeHtml projects by value, not by attribute name (GATE-CMP-027)", () => {
  const sanitize = (body: string): Document => {
    document.documentElement.innerHTML = `<head><base href="${CREDENTIAL_SAFE_URL_PAGE}"></head><body></body>`;
    const html = `<!doctype html><html><body>${body}</body></html>`;
    return new DOMParser().parseFromString(
      sanitizeCredentialSafeHtml(html, credentialSafeUrlOriginAndPath),
      "text/html"
    );
  };
  const CRED = "https://user:password@evil.test/q/?token=do-not-leak#private";

  it("strips credentials from every URL-valued attribute the old five-name set skipped", () => {
    const doc = sanitize(
      `<a id="c" cite="${CRED}">c</a>` +
      `<object id="d" data="${CRED}"></object>` +
      `<body id="b" background="${CRED}"></body>` +
      `<img id="l" longdesc="${CRED}">`
    );
    for (const id of ["c", "d", "b", "l"]) {
      const value = doc.querySelector(`#${id}`)?.getAttributeNames()
        .map((name) => doc.querySelector(`#${id}`)?.getAttribute(name) ?? "")
        .join(" ") ?? "";
      expect(value, `#${id} must not carry the credential`).not.toMatch(LEAK);
    }
  });

  it("projects EVERY candidate of a srcset and keeps its descriptors", () => {
    const doc = sanitize(
      `<img id="s" srcset="https://user:password@evil.test/a.png?token=do-not-leak 1x, https://cdn.test/b.png 2x">`
    );
    const srcset = doc.querySelector("#s")?.getAttribute("srcset") ?? "";
    expect(srcset).not.toMatch(LEAK);
    // The regression the verifier warned about: dropping attributes breaks page reconstruction, so the
    // candidate list must survive as a list, descriptors intact, not collapse to one URL or vanish.
    expect(srcset).toContain("1x");
    expect(srcset).toContain("2x");
    expect(srcset).toContain("https://cdn.test/b.png");
    expect(srcset.split(",").length).toBe(2);
  });

  it("projects each URL of a space-separated ping list", () => {
    const doc = sanitize(`<a id="p" ping="${CRED} https://beacon.test/ok">p</a>`);
    const ping = doc.querySelector("#p")?.getAttribute("ping") ?? "";
    expect(ping).not.toMatch(LEAK);
    expect(ping).toContain("https://beacon.test/ok");
  });

  it("catches an attribute NOBODY enumerated, which is the whole point of the rule", () => {
    const doc = sanitize(`<div id="x" data-next-url="${CRED}" data-invented-today="${CRED}"></div>`);
    const element = doc.querySelector("#x");
    expect(element?.getAttribute("data-next-url") ?? "", "an unenumerated attribute").not.toMatch(LEAK);
    expect(element?.getAttribute("data-invented-today") ?? "", "an attribute invented today").not.toMatch(LEAK);
  });

  it("closes the list-SHAPED twin of every name it does not know (round 6)", () => {
    // The hole a skeptic found in the first version within the hour: `data-srcset` is the most-deployed
    // lazy-loading spelling on the web, it is list-shaped, and its NAME is in no set — so interior
    // whitespace alone carried the credential straight through.
    const doc = sanitize(
      `<img id="ds" data-srcset="${CRED} 1x, https://cdn.test/b.png 2x">` +
      `<a id="db" data-beacons="${CRED} https://b.test/ok">b</a>` +
      `<img id="dl" data-lazy-src="${CRED}">`
    );
    for (const id of ["ds", "db", "dl"]) {
      const element = doc.querySelector(`#${id}`);
      const joined = (element?.getAttributeNames() ?? [])
        .map((name) => element?.getAttribute(name) ?? "")
        .join(" ");
      expect(joined, `#${id} is list-shaped and unenumerated`).not.toMatch(LEAK);
    }
    // and the descriptors that make it a candidate list survive
    const dsValue = doc.querySelector("#ds")?.getAttribute("data-srcset") ?? "";
    expect(dsValue).toContain("1x");
    expect(dsValue).toContain("2x");
    expect(dsValue).toContain("https://cdn.test/b.png");
  });

  it("projects a protocol-relative reference, which never parses standalone", () => {
    const doc = sanitize(`<div id="pr" data-endpoint="//user:password@evil.test/q/?token=do-not-leak"></div>`);
    expect(doc.querySelector("#pr")?.getAttribute("data-endpoint") ?? "").not.toMatch(LEAK);
  });

  it("leaves prose alone: text that CONTAINS a URL is page content, not a URL-valued attribute", () => {
    const doc = sanitize(`<img id="t" alt="Reset link: ${CRED}" title="see ${CRED}">`);
    const element = doc.querySelector("#t");
    // ROUND 6 — this assertion CHANGED, and strictly tightened. It used to read:
    //     expect(element?.getAttribute("alt") ?? "").toMatch(LEAK);
    // i.e. prose KEEPS its credential, mirroring the settled GATE-CMP-007 boundary where `- text:`
    // lines are never projected. Once the rule moved to tokens, the URL inside prose is projected too:
    // the WORDS survive (page reconstruction, the budgeted regression) and the credential does not.
    // That is better on both counts, so the weaker assertion is retired rather than the fix narrowed —
    // and the boundary it came from still holds on the surface it was settled for, the snapshot's
    // `- text:` lines, which this sanitizer does not touch.
    expect(element?.getAttribute("alt") ?? "").toContain("Reset link:");
    expect(element?.getAttribute("alt") ?? "").not.toMatch(LEAK);
    expect(element?.getAttribute("alt") ?? "").toContain("https://evil.test/q/");
  });

  it("still resolves an ordinary relative href against the base", () => {
    const doc = sanitize(`<a id="r" href="orders/">r</a><img id="i" src="/static/logo.png">`);
    expect(doc.querySelector("#r")?.getAttribute("href")).toBe("http://127.0.0.1:4173/admin/reports/orders/");
    expect(doc.querySelector("#i")?.getAttribute("src")).toBe("http://127.0.0.1:4173/static/logo.png");
  });

  // ------------------------------------------------------------------------------------------------
  // ROUND 7. Three vectors that defeated the round-6 token rule, each closed by REMOVING one of its
  // assumptions rather than by adding a spelling to it. Measured on the row's own recipe plane, in
  // jsdom through the real exported function with the real projection passed in.
  // ------------------------------------------------------------------------------------------------

  it("treats a comma as URL CONTENT until the token as a whole fails to parse (round 7)", () => {
    // A comma is legal in userinfo, in a path and in a query. The round-6 rule split on commas BEFORE
    // parsing, so each half failed and the whole credentialed URL was left verbatim. Measured at
    // 724cb854: `data-lazy-src` kept `https://user:pa,ss@evil.test/q/` byte for byte, and
    // `https://us,er:password@evil.test/q/?token=do-not-leak` came back as
    // `https://us/,er:password@evil.test/q/?token=do-not-leak` — mangled AND still leaking.
    const doc = sanitize(
      `<img id="k1" data-lazy-src="https://us,er:password@evil.test/q/?token=do-not-leak">` +
      `<img id="k2" data-lazy-src="https://user:pa,ss@evil.test/q/">` +
      `<div id="k3" data-x="https://user:password@evil.test/q/?a=1,token=do-not-leak"></div>`
    );
    expect(doc.querySelector("#k1")?.getAttribute("data-lazy-src")).toBe("https://evil.test/q/");
    expect(doc.querySelector("#k2")?.getAttribute("data-lazy-src")).toBe("https://evil.test/q/");
    expect(doc.querySelector("#k3")?.getAttribute("data-x")).toBe("https://evil.test/q/");
  });

  it("still splits a candidate LIST on its commas, which is what the comma rule must not cost", () => {
    // The budgeted regression: trying the token whole first must not stop `1x,<url>` separating. The
    // credentialed URL is deliberately the one AFTER the comma-with-no-space, so this fails if the
    // comma fallback is dropped — the first draft of this test used a clean `https://cdn.test/...`
    // there, which is already origin+path, so it passed with the fallback reverted and proved nothing.
    const doc = sanitize(
      `<img id="kl" data-srcset="https://cdn.test/a.png 1x,${CRED} 2x,https://cdn.test/c.png 3x">`
    );
    const value = doc.querySelector("#kl")?.getAttribute("data-srcset") ?? "";
    expect(value).not.toMatch(LEAK);
    expect(value).toContain("https://cdn.test/a.png");
    expect(value).toContain("https://evil.test/q/");
    expect(value).toContain("https://cdn.test/c.png");
    expect(value).toContain("1x");
    expect(value).toContain("3x");
  });

  it("finds a foreign authority in any spelling the URL PARSER accepts, not just `//` (round 7)", () => {
    // `startsWith("//")` was one spelling of one shape. The WHATWG parser reads a backslash as a slash
    // for http(s), so all of these resolve to `http://user:password@evil.test/q/` in a real browser;
    // at 724cb854 every one of them survived verbatim in `htmlPreview`.
    const doc = sanitize(
      `<div id="b1" data-x="\\\\user:password@evil.test/q/"></div>` +
      `<div id="b2" data-x="/\\user:password@evil.test/q/"></div>` +
      `<div id="b3" data-x="\\/user:password@evil.test/q/"></div>` +
      `<div id="b4" data-x="///user:password@evil.test/q/?token=do-not-leak"></div>`
    );
    for (const id of ["b1", "b2", "b3", "b4"]) {
      const element = doc.querySelector(`#${id}`);
      const joined = (element?.getAttributeNames() ?? []).map((n) => element?.getAttribute(n) ?? "").join(" ");
      expect(joined, `#${id} resolves onto a host the page does not have`).not.toMatch(LEAK);
    }
    // ...and the half of the rule that makes it a rule and not a filter: a token that resolves onto the
    // PAGE's own host is an ordinary word and must survive untouched, or this eats every page's prose.
    const prose = sanitize(
      `<img id="p" alt="see docs/guide and orders/ for 1/2 of them" data-note="C:\\Users\\report.txt">`
    );
    expect(prose.querySelector("#p")?.getAttribute("alt")).toBe("see docs/guide and orders/ for 1/2 of them");
    expect(prose.querySelector("#p")?.getAttribute("data-note")).toBe("C:\\Users\\report.txt");
  });

  it("drops a URL smuggled across characters the URL parser removes (round 7)", () => {
    // `ht<TAB>tps://user:password@evil.test/...` is a LIVE credentialed URL to a browser — the parser
    // removes interior tab/LF/CR before reading — and two unparseable fragments to any tokenizer. To
    // the `srcset` splitter it is a harmless relative `ht` followed by a credential-bearing
    // "descriptor", which is how the list branch leaked it too. There is no honest projection of a URL
    // that is not contiguous, so the value is dropped.
    const doc = sanitize(
      `<div id="s1" data-x="ht&#9;tps://user:password@evil.test/q/?token=do-not-leak"></div>` +
      `<img id="s2" data-srcset="ht&#10;tps://user:password@evil.test/a.png 1x">` +
      `<img id="s3" srcset="ht&#9;tps://user:password@evil.test/a.png 1x">`
    );
    for (const id of ["s1", "s2", "s3"]) {
      const element = doc.querySelector(`#${id}`);
      const joined = (element?.getAttributeNames() ?? []).map((n) => element?.getAttribute(n) ?? "").join(" ");
      expect(joined, `#${id} smuggles a URL across whitespace`).not.toMatch(LEAK);
    }
    // The budgeted regression: an attribute that merely WRAPS across lines around real URLs still holds
    // each of them contiguously, so it is projected, not dropped.
    const wrapped = sanitize(
      `<img id="w" data-srcset="${CRED}&#10;  1x, https://cdn.test/b.png 2x" aria-label="line one&#10;line two">`
    );
    const value = wrapped.querySelector("#w")?.getAttribute("data-srcset") ?? "";
    expect(value).not.toMatch(LEAK);
    expect(value).toContain("https://cdn.test/b.png");
    expect(wrapped.querySelector("#w")?.getAttribute("aria-label")).toContain("line one");
  });

  it("drops a smuggled URL even when it STANDS BESIDE an innocent one (round 7, self-attack)", () => {
    // This is the guard's own first version failing, kept as a test because it failed to me rather
    // than to a skeptic. That version asked "does the contiguous form hold a URL where the raw form
    // holds none" — so a smuggled URL walked past it by standing next to a clean one, which made the
    // raw form hold a URL. Both of these leaked verbatim. The question is not whether a URL appears
    // when tab/LF/CR come out, but whether an AUTHORITY does: a host, or a credential on a host, that
    // was not already visible. `#q2` is the shape that forbids the blunter rule of comparing URL sets.
    const doc = sanitize(
      `<div id="q0" data-x="https://cdn.test/ok ht&#9;tps://user:password@evil.test/q/?token=do-not-leak"></div>` +
      `<div id="q1" data-x="https://cdn.test/ok ht&#9;tps://user:password@cdn.test/q"></div>` +
      `<div id="q2" data-x="https://a.test/x&#10;https://b.test/y"></div>` +
      `<div id="q3" data-x="see&#10;${CRED}"></div>`
    );
    expect(doc.querySelector("#q0")?.getAttribute("data-x") ?? "").not.toMatch(LEAK);
    expect(doc.querySelector("#q1")?.getAttribute("data-x") ?? "").not.toMatch(LEAK);
    // Wrapping two ordinary URLs across a line reveals no new authority, so nothing is dropped.
    expect(doc.querySelector("#q2")?.getAttribute("data-x")).toBe("https://a.test/x\nhttps://b.test/y");
    // Nor does wrapping prose around one: the words survive and the URL is projected in place.
    expect(doc.querySelector("#q3")?.getAttribute("data-x")).toBe("see\nhttps://evil.test/q/");
  });

  it("drops a URL split ANYWHERE, not just at its authority (round 7, second self-attack)", () => {
    // The guard's SECOND wrong version compared authorities, which a split placed after the authority
    // walked straight past: no new host appears, and the tail resolves same-origin, so both halves look
    // innocent while the browser reads one URL with the query on it. Measured before this fix:
    //   data-x="https://user:password@evil.test/x<LF>?token=do-not-leak#private"
    //     -> "https://evil.test/x\n?token=do-not-leak#private"   (credential gone, QUERY AND FRAGMENT NOT)
    // which falsified the sentence on `htmlPreview` in the same commit that wrote it. The guard is now
    // a post-condition on the OUTPUT: nothing emitted may become a URL carrying userinfo, a query or a
    // fragment once the parser removes what it removes.
    const doc = sanitize(
      `<div id="z1" data-x="https://user:password@evil.test/x&#10;?token=do-not-leak#private"></div>` +
      `<div id="z2" data-x="https://evil.test/a&#10;b?token=do-not-leak"></div>` +
      `<div id="z3" data-x="https://cdn.test/a&#9;?token=do-not-leak"></div>`
    );
    for (const id of ["z1", "z2", "z3"]) {
      expect(doc.querySelector(`#${id}`)?.getAttribute("data-x") ?? "", `#${id}`).not.toMatch(LEAK);
    }
    // The cost boundary this must NOT cross: two ordinary URLs wrapped across a line join into
    // origin+path with nothing on it, so nothing is dropped — including when one of them had a query,
    // because projection already removed it before the post-condition looks.
    const wrapped = sanitize(
      `<div id="z4" data-x="https://a.test/x&#10;https://b.test/y"></div>` +
      `<div id="z5" data-x="https://a.test/x?q=1&#10;https://b.test/y"></div>` +
      `<div id="z6" data-x="https://user:password@evil.test/x&#10;/more"></div>`
    );
    expect(wrapped.querySelector("#z4")?.getAttribute("data-x")).toBe("https://a.test/x\nhttps://b.test/y");
    expect(wrapped.querySelector("#z5")?.getAttribute("data-x")).toBe("https://a.test/x\nhttps://b.test/y");
    // A PATH split across a line is not a leak: the projection keeps paths by contract, and what the
    // parser rejoins here carries no userinfo, query or fragment.
    expect(wrapped.querySelector("#z6")?.getAttribute("data-x")).toBe("https://evil.test/x\n/more");
  });

  it("applies the comma rule to the srcset LIST branch too, which is its twin (round 7)", () => {
    // The twin the first draft of this fix measured and filed as "pre-existing": the list branch still
    // split on commas BEFORE parsing — the exact assumption removed from the token branch — so
    // `srcset="https://user:pa,ss@evil.test/a.png 1x"` came back as
    // `http://127.0.0.1:4173/admin/reports/ss@evil.test/a.png 1x`: half the password and the attacker's
    // host laundered into a same-origin PATH by the sanitizer, which is GATE-CMP-023's own mechanism.
    // The list now splits candidates the way the HTML parser does: on whitespace, with a comma
    // separating only where it terminates the URL run or sits in descriptor position.
    const doc = sanitize(
      `<img id="y1" srcset="https://user:pa,ss@evil.test/a.png 1x">` +
      `<img id="y2" srcset="ht&#9;tps://user:password@evil.test/a.png 1x">` +
      `<img id="y3" srcset="https://cdn.test/a.png 1x, https://cdn.test/b.png 2x">` +
      `<img id="y4" srcset="a.png, b.png">` +
      `<img id="y5" srcset="a.png,b.png 2x">`
    );
    expect(doc.querySelector("#y1")?.getAttribute("srcset")).toBe("https://evil.test/a.png 1x");
    expect(doc.querySelector("#y2")?.getAttribute("srcset") ?? "").not.toMatch(LEAK);
    // The candidate grammar must still be a candidate grammar.
    expect(doc.querySelector("#y3")?.getAttribute("srcset")).toBe(
      "https://cdn.test/a.png 1x, https://cdn.test/b.png 2x"
    );
    expect(doc.querySelector("#y4")?.getAttribute("srcset")).toBe(
      "http://127.0.0.1:4173/admin/reports/a.png, http://127.0.0.1:4173/admin/reports/b.png"
    );
    // A comma with no whitespace after it is URL content to the HTML parser, so it stays one candidate.
    expect(doc.querySelector("#y5")?.getAttribute("srcset")).toBe(
      "http://127.0.0.1:4173/admin/reports/a.png,b.png 2x"
    );
  });

  it("validates srcset DESCRIPTORS against their grammar, and leaves templated CDN markup alone", () => {
    // Two findings from one measurement. (a) The list branch can only be guarded on its INPUT, where a
    // query is still an ordinary part of a URL — so carrying the token branch's query clause there
    // DROPPED `srcset="https://cdn.test/a.png?v=1<LF>  1x, …"`, which is what WordPress, next/image and
    // every CDN emit. The input guard now asks the AUTHORITY question only. (b) What that no longer
    // catches is a URL split into DESCRIPTOR position, where the authority never changes and no
    // projection is ever applied — so the descriptor is validated against its grammar instead, which
    // closes the tab/LF split and the SPACE one together without a whitespace clause at all.
    const doc = sanitize(
      `<img id="d1" srcset="https://cdn.test/a.png?v=1&#10;  1x, https://cdn.test/b.png 2x">` +
      `<a   id="d2" ping="https://beacon.test/a?v=1&#10;https://beacon.test/b">p</a>` +
      `<img id="d3" srcset="https://user:password@evil.test/a.png&#10;?token=do-not-leak 1x">` +
      `<img id="d4" srcset="https://user:password@evil.test/a.png ?token=do-not-leak 1x">` +
      `<img id="d5" srcset="https://cdn.test/a.png 400w, https://cdn.test/b.png 1.5x, https://cdn.test/c.png">`
    );
    // (a) survives, with the query projected off each candidate and both candidates intact.
    expect(doc.querySelector("#d1")?.getAttribute("srcset")).toBe(
      "https://cdn.test/a.png 1x, https://cdn.test/b.png 2x"
    );
    expect(doc.querySelector("#d2")?.getAttribute("ping")).toBe("https://beacon.test/a https://beacon.test/b");
    // (b) both split forms are refused, the newline one and the space one.
    expect(doc.querySelector("#d3")?.getAttribute("srcset") ?? "").not.toMatch(LEAK);
    expect(doc.querySelector("#d4")?.getAttribute("srcset") ?? "").not.toMatch(LEAK);
    // and the grammar is the real grammar: width, density and no descriptor at all.
    expect(doc.querySelector("#d5")?.getAttribute("srcset")).toBe(
      "https://cdn.test/a.png 400w, https://cdn.test/b.png 1.5x, https://cdn.test/c.png"
    );
  });

  it("keeps the AUTHORITY check on the list input, which `ping` has no descriptor grammar to replace", () => {
    // Found by asking where the list-branch input guard is still load-bearing once the descriptor
    // grammar exists, because a revert that fails nothing is a revert that proves nothing. It is
    // `ping`, which has no descriptors: with the guard removed,
    //   ping="//user:password@evil<TAB>.test/beacon"
    // comes back as "http://evil/ http://127.0.0.1:4173/admin/reports/.test/beacon" — no literal
    // credential, so a LEAK regex would pass it, and that is exactly the problem. The browser beacons
    // to http://user:password@evil.test/beacon; the model is handed a confident WRONG host and a
    // laundered same-origin path. A smuggled authority is refused, not guessed at.
    const doc = sanitize(
      `<a id="g1" ping="//user:password@evil&#9;.test/beacon">x</a>` +
      `<a id="g2" ping="ht&#9;tps://user:password@evil.test/beacon">x</a>` +
      `<a id="g3" ping="https://beacon.test/a https://beacon.test/b">x</a>`
    );
    expect(doc.querySelector("#g1")?.getAttribute("ping")).toBeNull();
    expect(doc.querySelector("#g2")?.getAttribute("ping")).toBeNull();
    // and an ordinary ping list is untouched.
    expect(doc.querySelector("#g3")?.getAttribute("ping")).toBe("https://beacon.test/a https://beacon.test/b");
  });

  it("stays self-contained too: the SANITIZER is composed into the page realm the same way", () => {
    // `evaluateWithUrlProjection` serializes this function with `toString()` and evaluates the text in
    // the page, where module bindings do not exist — the same mechanism the projection above is pinned
    // against, and this round added nested closures, a Set and Array.from to it.
    const composed = new Function(
      "input",
      `const projectUrl = ${credentialSafeUrlOriginAndPath.toString()};\nreturn (${sanitizeCredentialSafeHtml.toString()})(input, projectUrl);`
    ) as (input: string) => string;
    document.documentElement.innerHTML = `<head><base href="${CREDENTIAL_SAFE_URL_PAGE}"></head><body></body>`;
    const out = composed(
      `<!doctype html><html><body><img id="z" data-lazy-src="https://user:pa,ss@evil.test/q/?token=do-not-leak"></body></html>`
    );
    expect(out).not.toMatch(LEAK);
    expect(out).toContain('data-lazy-src="https://evil.test/q/"');
  });

  /**
   * ROUND 7 — THE BOUNDARY, PINNED SO THE DOC CANNOT OUTRUN THE MECHANISM AGAIN.
   *
   * GATE-CMP-027's residual was a sentence, not a token: `OmegaBrowserToolResult.accessibilitySnapshot`
   * asserted that `htmlPreview` held the same "credentials, query and fragment are never retained"
   * invariant. It does not and cannot. These assertions record exactly what it retains, so that any
   * future narrowing of the doc has to come here and delete one.
   */
  it("RETAINS, by declared boundary: relative query/fragment, rendered text, and unparseable shapes", () => {
    const doc = sanitize(
      `<img id="n1" src="/account/reset?token=do-not-leak#private">` +
      `<img id="n2" data-lazy-src="/account/reset?token=do-not-leak#private">` +
      `<p id="n3">${CRED}</p>` +
      `<img id="n4" alt="(${CRED})">`
    );
    // The NAME is what makes a relative reference projectable, so the twins disagree on purpose.
    expect(doc.querySelector("#n1")?.getAttribute("src")).toBe("http://127.0.0.1:4173/account/reset");
    expect(doc.querySelector("#n2")?.getAttribute("data-lazy-src")).toBe("/account/reset?token=do-not-leak#private");
    // Rendered text is page content on every surface — the settled GATE-CMP-007 boundary.
    expect(doc.querySelector("#n3")?.textContent).toBe(CRED);
    // A credential-shaped string no parser reads as an absolute URL resolves onto the PAGE's own host,
    // so it is page content by the same definition (GATE-CMP-023, settled round 4).
    expect(doc.querySelector("#n4")?.getAttribute("alt")).toBe(`(${CRED})`);

    // THE SPACE TWIN of the tab/LF vectors above, and the line between them. Tab, LF and CR are the
    // characters the URL parser REMOVES, so they cannot separate a URL and the sanitizer rejoins them
    // and refuses what it finds. A space is a character the parser ENCODES — `/x %3F` stays in the
    // path — so the tail after one is a separate relative reference, which is the class already
    // declared above. Closing it would eat every `alt="… https://a.test/x? Then …"`. In the LIST
    // branch the same shape IS refused, because there the tail lands in descriptor position and the
    // descriptor grammar rejects it; that asymmetry is deliberate and measured.
    const spaced = sanitize(
      `<div id="n5" data-x="https://user:password@evil.test/x ?token=do-not-leak#private"></div>` +
      `<img id="n6" alt="Visit https://a.test/x? Then read on.">`
    );
    expect(spaced.querySelector("#n5")?.getAttribute("data-x")).toBe(
      "https://evil.test/x ?token=do-not-leak#private"
    );
    // MEASURED, NOT ASSUMED, and it is not what I first asserted: the trailing `?` is eaten, because
    // `https://a.test/x?` IS a URL — with an empty query — and the projection drops queries. This is
    // the round-6 token rule's behaviour AT THE PIN (724cb854 returns the identical string), so it is
    // pre-existing and is recorded rather than blessed: a fidelity narrowing of prose in the same
    // family as the `link:` one that commit already documented, and no leak of anything.
    expect(spaced.querySelector("#n6")?.getAttribute("alt")).toBe("Visit https://a.test/x Then read on.");
  });
});

/**
 * ROUND 7 — THE FIVE SURFACES, MEASURED TOGETHER AT ONE TIP.
 *
 * GATE-CMP-027 changed `htmlPreview` alone while GATE-CMP-007's close was argued on the others, so the
 * question "do they still agree?" needs one fixture read by all five readers rather than five suites.
 * They agree on the rule that is actually asserted — a URL a surface RESOLVES is reduced to origin and
 * path — and they agree, equally, on what that rule does not cover.
 *
 * `textPreview` is the fifth and is not exercised here because it has no collector to exercise: the
 * provider assigns it straight from `page.locator("body").innerText()` and truncates it, with no
 * projection call anywhere on that path, which is why the doc comment does not name it.
 */
describe("the credential-safe invariant across all five model-facing surfaces (round 7)", () => {
  const CRED = "https://user:password@evil.test/q/?token=do-not-leak#private";
  const FIXTURE =
    `<a id="link" href="${CRED}">${CRED}</a>` +
    `<img id="lazy" src="/account/reset?token=do-not-leak" data-lazy-src="/account/reset?token=do-not-leak">`;

  let originalGetClientRects: typeof HTMLElement.prototype.getClientRects;
  beforeEach(() => {
    originalGetClientRects = HTMLElement.prototype.getClientRects;
    HTMLElement.prototype.getClientRects = function getClientRects() {
      return { length: 1 } as DOMRectList;
    };
    document.documentElement.innerHTML = `<head><base href="${CREDENTIAL_SAFE_URL_PAGE}"></head><body>${FIXTURE}</body>`;
  });
  afterEach(() => {
    HTMLElement.prototype.getClientRects = originalGetClientRects;
    document.documentElement.innerHTML = "<head></head><body></body>";
  });

  it("every surface that RESOLVES a URL reduces it to origin and path", () => {
    const snapshot = credentialSafeAccessibilitySnapshot(
      `- link "x" [ref=e1]:\n  - /url: ${CRED}`,
      CREDENTIAL_SAFE_URL_PAGE
    );
    expect(snapshot).toContain("- /url: https://evil.test/q/");
    expect(snapshot).not.toMatch(LEAK);

    const html = sanitizeCredentialSafeHtml(
      `<!doctype html><html><body>${FIXTURE}</body></html>`,
      credentialSafeUrlOriginAndPath
    );
    const parsedHtml = new DOMParser().parseFromString(html, "text/html");
    expect(parsedHtml.querySelector("#link")?.getAttribute("href")).toBe("https://evil.test/q/");

    const links = collectBrowserSiteLinks(
      { containsAny: [], includeHidden: true, maxLinks: OMEGA_BROWSER_LINKS_MAX_LINKS },
      credentialSafeUrlOriginAndPath
    );
    expect(links.links.map((link) => link.href)).toContain("https://evil.test/q/");

    const query = collectBrowserDomQuery(
      normalizeBrowserDomQueryInput({ selector: "a", fields: [{ name: "href", source: "href" }] }),
      credentialSafeUrlOriginAndPath
    );
    expect(query.rows.flatMap((row) => row["href"] as string[])).toEqual(["https://evil.test/q/"]);
  });

  it("no surface projects RENDERED TEXT, and htmlPreview alone keeps a relative query", () => {
    // The one place the surfaces genuinely differ, stated rather than left for a skeptic to find.
    const html = sanitizeCredentialSafeHtml(
      `<!doctype html><html><body>${FIXTURE}</body></html>`,
      credentialSafeUrlOriginAndPath
    );
    const parsedHtml = new DOMParser().parseFromString(html, "text/html");
    expect(parsedHtml.querySelector("#lazy")?.getAttribute("src")).toBe("http://127.0.0.1:4173/account/reset");
    expect(parsedHtml.querySelector("#lazy")?.getAttribute("data-lazy-src")).toBe("/account/reset?token=do-not-leak");

    // Text: identical on every surface that carries it, and it carries the credential verbatim.
    expect(parsedHtml.querySelector("#link")?.textContent).toBe(CRED);
    const snapshotText = credentialSafeAccessibilitySnapshot(`- paragraph [ref=e1]:\n  - text: ${CRED}`, CREDENTIAL_SAFE_URL_PAGE);
    expect(snapshotText).toContain(CRED);
    const links = collectBrowserSiteLinks(
      { containsAny: [], includeHidden: true, maxLinks: OMEGA_BROWSER_LINKS_MAX_LINKS },
      credentialSafeUrlOriginAndPath
    );
    expect(links.links.map((link) => link.label)).toContain(CRED);
  });
});
