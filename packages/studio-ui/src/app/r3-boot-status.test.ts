// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { indexHtml, NONCE_PLACEHOLDER } from "../../build/app-bundle.mjs";

const loading = "Loading Studio…";
const stillLoading = "Still loading Studio…";
const statusSelector = '#root > .studio-boot [role="status"]';

const pages = [
  { name: "indexHtml()", html: () => indexHtml("main-TEST.js", "main-TEST.css") },
  {
    name: "built index.html",
    html: () =>
      readFileSync(
        path.join(path.dirname(fileURLToPath(import.meta.url)), "../../dist/app/index.html"),
        "utf8",
      ),
  },
];

function parse(html: string) {
  return new DOMParser().parseFromString(html, "text/html");
}

afterEach(() => vi.useRealTimers());

describe.each(pages)("boot status in $name", ({ html }) => {
  it("renders the live status empty, so the words set into it are announced", () => {
    const status = parse(html()).querySelector(statusSelector);
    expect(status, "status inside the boot shell").not.toBeNull();
    expect(status?.textContent, "status in the HTML").toBe("");
  });

  it("sets Loading Studio… shortly after, then Still loading Studio… at 4000 ms, in the same element", () => {
    const doc = parse(html());
    const status = doc.querySelector(statusSelector);
    const scripts = [...doc.scripts].filter(
      (tag) => !tag.hasAttribute("src") && tag.textContent?.includes(loading),
    );
    expect(scripts, "one inline script sets the status").toHaveLength(1);
    const script = scripts[0]!;
    expect(script.getAttribute("nonce")).toBe(NONCE_PLACEHOLDER);
    expect(script.textContent).toContain(stillLoading);

    vi.useFakeTimers();
    new Function("document", "localStorage", "setTimeout", script.textContent ?? "")(
      doc,
      localStorage,
      setTimeout,
    );
    expect(status?.textContent, "empty as the script starts").toBe("");
    vi.advanceTimersByTime(100);
    expect(status?.textContent, "status by 100 ms").toBe(loading);
    vi.advanceTimersByTime(3899);
    expect(status?.textContent).toBe(loading);
    vi.advanceTimersByTime(1);
    expect(status?.textContent, "status at 4000 ms").toBe(stillLoading);
    expect(doc.querySelector(statusSelector)).toBe(status);
  });

  it("names the product in the 48 px boot header", () => {
    const header = parse(html()).querySelector("#root > .studio-boot > header.header");
    expect(header?.textContent?.trim()).toBe("Omega Studio");
  });

  it("does not put the wait down to the size of the project", () => {
    expect(html()).not.toMatch(/large projects/i);
  });

  it("keeps a nonce on every inline script and style, and no style attribute", () => {
    const doc = parse(html());
    for (const tag of doc.querySelectorAll("script, style"))
      expect(tag.getAttribute("nonce")).toBe(NONCE_PLACEHOLDER);
    expect(doc.querySelector("[style]")).toBeNull();
  });
});
