// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OMEGA_BROWSER_DOM_QUERY_DEFAULT_MAX_ROWS,
  OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS,
  OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS,
  OMEGA_BROWSER_DOM_QUERY_MAX_RESULT_CHARS,
  OMEGA_BROWSER_DOM_QUERY_MAX_ROWS,
  OMEGA_BROWSER_DOM_QUERY_MAX_SCANNED_ROOTS,
  OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD,
  OMEGA_BROWSER_DOM_QUERY_PROTOCOL,
  buildBrowserDomQueryResult,
  collectBrowserDomQuery,
  normalizeBrowserDomQueryInput,
  type BrowserDomQueryCollection,
  type NormalizedBrowserDomQueryInput,
  type OmegaBrowserDomQueryInput,
  type OmegaBrowserDomQueryResult,
} from "./dom-query.js";
import { credentialSafeUrlOriginAndPath } from "./credential-safe-url.js";

describe("browser DOM query", () => {
  let originalGetClientRects: typeof HTMLElement.prototype.getClientRects;

  beforeEach(() => {
    originalGetClientRects = HTMLElement.prototype.getClientRects;
    HTMLElement.prototype.getClientRects = function getClientRects() {
      return { length: 1 } as DOMRectList;
    };
    document.documentElement.innerHTML = "<head></head><body></body>";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    HTMLElement.prototype.getClientRects = originalGetClientRects;
    document.documentElement.innerHTML = "<head></head><body></body>";
  });

  it("exports the protocol and every hard bound", () => {
    expect(OMEGA_BROWSER_DOM_QUERY_PROTOCOL).toBe("omega-browser-dom-query/v0");
    expect(OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS).toBe(16);
    expect(OMEGA_BROWSER_DOM_QUERY_MAX_ROWS).toBe(1_000);
    expect(OMEGA_BROWSER_DOM_QUERY_DEFAULT_MAX_ROWS).toBe(100);
    expect(OMEGA_BROWSER_DOM_QUERY_MAX_SCANNED_ROOTS).toBe(5_000);
    expect(OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD).toBe(20);
    expect(OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS).toBe(1_000);
    expect(OMEGA_BROWSER_DOM_QUERY_MAX_RESULT_CHARS).toBe(1_000_000);
  });

  it("normalizes defaults, whitespace, and predicates into a serializable request", () => {
    const normalized = normalizeBrowserDomQueryInput({
      selector: "  article.record  ",
      fields: [
        { name: " display   name ", selector: "  h2  ", source: "text" },
        { name: "id", source: "id" },
      ],
      where: [{
        field: " display name ",
        equalsAny: [" Alice   Smith "],
        containsAny: [" Smith "],
      }],
    });

    expect(normalized).toEqual({
      selector: "article.record",
      fields: [
        { name: "display name", selector: "h2", source: "text" },
        { name: "id", source: "id" },
      ],
      where: [{
        field: "display name",
        equalsAny: ["Alice Smith"],
        containsAny: ["Smith"],
        caseSensitive: true,
      }],
      maxRows: 100,
    });
    expect(normalizeBrowserDomQueryInput({
      selector: '  [data-label="a  b"]  ',
      fields: [{ name: "label", selector: '  [data-part="x  y"]  ', source: "text" }],
    })).toMatchObject({
      selector: '[data-label="a  b"]',
      fields: [{ name: "label", selector: '[data-part="x  y"]', source: "text" }],
    });
  });

  it("normalizes empty optional predicate branches without weakening the nonempty predicate requirement", () => {
    const emptyEquals = normalizeBrowserDomQueryInput({
      selector: ".record",
      fields: [{ name: "name", source: "text" }],
      where: [{ field: "name", equalsAny: [], containsAny: [" Smith "] }],
    });
    const emptyContains = normalizeBrowserDomQueryInput({
      selector: ".record",
      fields: [{ name: "name", source: "text" }],
      where: [{ field: "name", equalsAny: [" Alice Smith "], containsAny: [] }],
    });

    expect(emptyEquals.where).toEqual([{
      field: "name",
      equalsAny: [],
      containsAny: ["Smith"],
      caseSensitive: true,
    }]);
    expect(emptyContains.where).toEqual([{
      field: "name",
      equalsAny: ["Alice Smith"],
      containsAny: [],
      caseSensitive: true,
    }]);
    expect(() => normalizeBrowserDomQueryInput({
      selector: ".record",
      fields: [{ name: "name", source: "text" }],
      where: [{ field: "name", equalsAny: [], containsAny: [] }],
    })).toThrow("requires a nonempty equalsAny or containsAny condition");
  });

  it("executes from its serialized function body without module-scope dependencies", () => {
    document.body.innerHTML = '<div class="record" id="record-1">  Public   text </div>';
    const normalized = normalizeBrowserDomQueryInput({
      selector: ".record",
      fields: [
        { name: "label", source: "text" },
        { name: "id", source: "id" },
      ],
    });
    const reconstructed = Function(`"use strict"; return (${collectBrowserDomQuery.toString()});`)() as
      (input: NormalizedBrowserDomQueryInput) => BrowserDomQueryCollection;

    expect(reconstructed(normalized)).toMatchObject({
      rows: [{ label: ["Public text"], id: ["record-1"] }],
      totalCandidates: 1,
      returnedRows: 1,
    });
  });

  it("projects multiple visible descendant values in DOM order and counts hidden roots", () => {
    document.body.innerHTML = [
      '<article class="record" id="record-1">',
      "  <h2>Alice Smith</h2>",
      '  <span class="tag">Priority</span><span class="tag">West</span>',
      '  <span class="tag" hidden>Hidden tag</span>',
      '  <a href="/profiles/1?token=secret#history">Profile</a>',
      '  <a href="#details">Details</a>',
      '  <a href="mailto:alice@example.test">Email</a>',
      "</article>",
      '<article class="record" id="record-2">',
      "  <h2>Bob Jones</h2>",
      '  <span class="tag">Enterprise</span>',
      '  <a href="https://user:password@other.test/orders/2?apiKey=secret">Order</a>',
      "</article>",
      '<article class="record" id="record-hidden" hidden><h2>Hidden Person</h2></article>',
    ].join("");

    const result = query({
      selector: ".record",
      fields: [
        { name: "rootId", source: "id" },
        { name: "name", selector: "h2", source: "text" },
        { name: "tags", selector: ".tag", source: "text" },
        { name: "paths", selector: "a", source: "href" },
      ],
    });

    expect(result).toMatchObject({
      complete: true,
      totalCandidates: 3,
      scannedCandidates: 3,
      visibleCandidates: 2,
      matchedRows: 2,
      returnedRows: 2,
      rows: [
        {
          rootId: ["record-1"],
          name: ["Alice Smith"],
          tags: ["Priority", "West"],
          paths: [`${location.origin}/profiles/1`, "#details"],
        },
        {
          rootId: ["record-2"],
          name: ["Bob Jones"],
          tags: ["Enterprise"],
          paths: ["https://other.test/orders/2"],
        },
      ],
    });
  });

  it("ANDs predicates while ORing exact and contains conditions across projected values", () => {
    document.body.innerHTML = [
      '<article class="record"><h2>Alice Smith</h2><b>ACTIVE</b><i>Priority</i><i>East</i></article>',
      '<article class="record"><h2>alice smith</h2><b>active</b><i>West</i></article>',
      '<article class="record"><h2>Bob Jones</h2><b>active</b><i>Enterprise</i></article>',
    ].join("");
    const fields = [
      { name: "name", selector: "h2", source: "text" },
      { name: "status", selector: "b", source: "text" },
      { name: "tags", selector: "i", source: "text" },
    ] as const;

    const exact = query({
      selector: ".record",
      fields: [...fields],
      where: [
        { field: "name", equalsAny: [" Alice   Smith "] },
        { field: "status", equalsAny: ["active"], caseSensitive: false },
        { field: "tags", containsAny: ["pri", "west"], caseSensitive: false },
      ],
    });
    expect(exact.rows).toEqual([{
      name: ["Alice Smith"],
      status: ["ACTIVE"],
      tags: ["Priority", "East"],
    }]);
    expect(exact.where[0]).toEqual({
      field: "name",
      equalsAny: ["Alice Smith"],
      containsAny: [],
      caseSensitive: true,
    });

    const conditionOr = query({
      selector: ".record",
      fields: [...fields],
      where: [{
        field: "name",
        equalsAny: ["Bob Jones"],
        containsAny: ["SMITH"],
        caseSensitive: false,
      }],
    });
    expect(conditionOr.rows.map((row) => row["name"])).toEqual([
      ["Alice Smith"],
      ["alice smith"],
      ["Bob Jones"],
    ]);
  });

  it("never exposes form values, hidden text, href credentials/query data, or arbitrary attributes", () => {
    document.body.innerHTML = [
      '<article class="record" data-secret="dataset-secret">',
      '  <label>Account <input name="account-name" type="password" value="form-secret"></label>',
      "  <textarea>textarea-secret</textarea>",
      "  <span hidden>hidden-secret</span>",
      '  <span style="display:none">css-hidden-secret</span>',
      '  <span aria-hidden="true">aria-hidden-secret</span>',
      "  <span>Public label</span>",
      '  <a href="https://credential-user:credential-password@example.test/orders/7?token=query-secret#private">Open</a>',
      "</article>",
    ].join("");

    const result = query({
      selector: ".record",
      fields: [
        { name: "summary", source: "text" },
        { name: "inputName", selector: "input", source: "name" },
        { name: "inputType", selector: "input", source: "type" },
        { name: "path", selector: "a", source: "href" },
      ],
    });
    expect(result.rows).toEqual([{
      summary: ["Account Public label Open"],
      inputName: ["account-name"],
      inputType: ["password"],
      path: ["https://example.test/orders/7"],
    }]);
    const serialized = JSON.stringify(result);
    for (const secret of [
      "dataset-secret",
      "form-secret",
      "textarea-secret",
      "hidden-secret",
      "css-hidden-secret",
      "aria-hidden-secret",
      "credential-user",
      "credential-password",
      "query-secret",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(() => normalizeBrowserDomQueryInput({
      selector: ".record",
      fields: [{ name: "leak", source: "value" }],
    } as unknown as OmegaBrowserDomQueryInput)).toThrow(/source must be one of/u);
    const stripped = normalizeBrowserDomQueryInput({
      selector: ".record",
      fields: [{ name: "safe", source: "text", attribute: "data-secret", expression: "document.cookie" }],
    } as unknown as OmegaBrowserDomQueryInput);
    expect(stripped.fields).toEqual([{ name: "safe", source: "text" }]);
  });

  it("reports maxRows separately while still scanning and counting every match", () => {
    document.body.innerHTML = [
      '<div class="record" id="one">One</div>',
      '<div class="record" id="two">Two</div>',
      '<div class="record" id="three">Three</div>',
    ].join("");

    const result = query({
      selector: ".record",
      fields: [{ name: "id", source: "id" }],
      maxRows: 1,
    });

    expect(result).toMatchObject({
      totalCandidates: 3,
      scannedCandidates: 3,
      visibleCandidates: 3,
      matchedRows: 3,
      returnedRows: 1,
      rows: [{ id: ["one"] }],
      scanTruncated: false,
      rowLimitTruncated: true,
      resultCharsTruncated: false,
      truncated: true,
      complete: false,
    });
    expect(result.warnings.join(" ")).toMatch(/maxRows=1/u);
  });

  it("reports independent value-count and text/attribute character truncation", () => {
    const tags = Array.from({ length: OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD + 1 }, (_, index) =>
      `<span class="tag">tag-${index}</span>`).join("");
    const longText = "t".repeat(OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS + 1);
    const longTitle = "a".repeat(OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS + 1);
    document.body.innerHTML = `<article class="record" title="${longTitle}"><p>${longText}</p>${tags}</article>`;

    const result = query({
      selector: ".record",
      fields: [
        { name: "tags", selector: ".tag", source: "text" },
        { name: "text", selector: "p", source: "text" },
        { name: "title", source: "title" },
      ],
    });

    expect(result.rows[0]?.["tags"]).toHaveLength(20);
    expect(result.rows[0]?.["text"]?.[0]).toHaveLength(1_000);
    expect(result.rows[0]?.["title"]?.[0]).toHaveLength(1_000);
    expect(result).toMatchObject({
      valueLimitTruncated: true,
      valueLimitTruncations: 1,
      fieldCharsTruncated: true,
      fieldCharTruncations: 2,
      textTruncations: 1,
      truncated: true,
      complete: false,
    });
  });

  it("caps scanned roots while preserving exact total and scanned candidate counters", () => {
    document.body.innerHTML = Array.from(
      { length: OMEGA_BROWSER_DOM_QUERY_MAX_SCANNED_ROOTS + 1 },
      (_, index) => `<div class="record" id="record-${index}"></div>`,
    ).join("");
    // jsdom matches its whole default stylesheet for each element it has not styled before. These have no style of their own and no page
    // stylesheet, so elements of one tag share a style: read it once per tag, not 5,000 times.
    const view = document.defaultView!;
    const computed = view.getComputedStyle.bind(view);
    const styleOfTag = new Map<string, CSSStyleDeclaration>();
    vi.spyOn(view, "getComputedStyle").mockImplementation((element) => {
      const style = styleOfTag.get(element.tagName) ?? computed(element);
      styleOfTag.set(element.tagName, style);
      return style;
    });

    const result = query({
      selector: ".record",
      fields: [{ name: "id", source: "id" }],
      where: [{ field: "id", equalsAny: ["record-0"] }],
      maxRows: 1_000,
    });

    expect(result).toMatchObject({
      totalCandidates: 5_001,
      scannedCandidates: 5_000,
      visibleCandidates: 5_000,
      matchedRows: 1,
      returnedRows: 1,
      scanTruncated: true,
      rowLimitTruncated: false,
      truncated: true,
      complete: false,
    });
  });

  it("returns only whole rows under the global serialized result character budget", () => {
    const denseValue = "x".repeat(OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS);
    document.body.innerHTML = Array.from(
      { length: 200 },
      (_, index) => `<div class="record" id="record-${index}" title="${denseValue}"></div>`,
    ).join("");
    const fields = Array.from({ length: OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS }, (_, index) => ({
      name: `field${index}`,
      source: "title" as const,
    }));

    const input = { selector: ".record", fields, maxRows: 1_000 };
    const normalized = normalizeBrowserDomQueryInput(input);
    const result = query(input);

    expect(result.totalCandidates).toBe(200);
    expect(result.scannedCandidates).toBe(200);
    expect(result.matchedRows).toBe(200);
    expect(result.returnedRows).toBeGreaterThan(0);
    expect(result.returnedRows).toBeLessThan(200);
    expect(result.resultChars).toBe(JSON.stringify(normalized).length + JSON.stringify(result.rows).length);
    expect(result.resultChars).toBeLessThanOrEqual(OMEGA_BROWSER_DOM_QUERY_MAX_RESULT_CHARS);
    expect(result).toMatchObject({
      scanTruncated: false,
      rowLimitTruncated: false,
      valueLimitTruncated: false,
      fieldCharsTruncated: false,
      resultCharsTruncated: true,
      truncated: true,
      complete: false,
    });
    expect(result.warnings.join(" ")).toMatch(/1000000-character result budget/u);
    expect(result.rows.at(-1)?.["field0"]).toEqual([denseValue]);
  });

  it("throws bounded actionable errors for duplicate/unknown fields, predicates, limits, and CSS", () => {
    const failures = [
      () => normalizeBrowserDomQueryInput({
        selector: ".record",
        fields: [
          { name: "name", source: "text" },
          { name: " name ", source: "id" },
        ],
      }),
      () => normalizeBrowserDomQueryInput({
        selector: ".record",
        fields: [{ name: "name", source: "text" }],
        where: [{ field: "missing", equalsAny: ["Alice"] }],
      }),
      () => normalizeBrowserDomQueryInput({
        selector: ".record",
        fields: [{ name: "name", source: "text" }],
        where: [{ field: "name" }],
      }),
      () => normalizeBrowserDomQueryInput({
        selector: ".record",
        fields: [{ name: "name", source: "text" }],
        where: [{ field: "name", containsAny: ["   "] }],
      }),
      () => normalizeBrowserDomQueryInput({
        selector: ".record",
        fields: [{ name: "name", source: "text" }],
        maxRows: 1_001,
      }),
      () => normalizeBrowserDomQueryInput({
        selector: "x".repeat(OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS + 1),
        fields: [{ name: "name", source: "text" }],
      }),
      () => normalizeBrowserDomQueryInput({
        selector: ".record",
        fields: [{
          name: "name",
          selector: "x".repeat(OMEGA_BROWSER_DOM_QUERY_MAX_FIELD_CHARS + 1),
          source: "text",
        }],
      }),
      () => normalizeBrowserDomQueryInput({
        selector: ".record",
        fields: [{ name: "name", source: "text" }],
        where: [{
          field: "name",
          equalsAny: Array.from({ length: OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD + 1 }, (_, index) => String(index)),
        }],
      }),
      () => collectBrowserDomQuery(normalizeBrowserDomQueryInput({
        selector: "[",
        fields: [{ name: "name", source: "text" }],
      }), credentialSafeUrlOriginAndPath),
      () => collectBrowserDomQuery(normalizeBrowserDomQueryInput({
        selector: ".record",
        fields: [{ name: "name", selector: "[", source: "text" }],
      }), credentialSafeUrlOriginAndPath),
    ];

    for (const fail of failures) {
      let error: unknown;
      try {
        fail();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message.length).toBeLessThan(500);
      expect((error as Error).message).toMatch(/browser_dom_query/u);
    }
  });
});

function query(input: OmegaBrowserDomQueryInput): OmegaBrowserDomQueryResult {
  const normalized = normalizeBrowserDomQueryInput(input);
  const collection = collectBrowserDomQuery(normalized, credentialSafeUrlOriginAndPath);
  return buildBrowserDomQueryResult(collection, {
    providerId: "playwright-test",
    url: location.href,
    title: "Fixture",
  });
}
