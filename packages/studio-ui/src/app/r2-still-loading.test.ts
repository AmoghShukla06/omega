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
  const doc = new DOMParser().parseFromString(html, "text/html");
  const script = [...doc.scripts].find((tag) => tag.textContent?.includes(stillLoading));
  return { doc, script };
}

function startBoot(doc: Document, script: HTMLScriptElement | undefined) {
  vi.useFakeTimers();
  new Function("document", "localStorage", "setTimeout", script?.textContent ?? "")(
    doc,
    localStorage,
    setTimeout,
  );
}

afterEach(() => vi.useRealTimers());

describe.each(pages)("$name", ({ html }) => {
  it("puts the delayed status in a nonce-bearing inline script without another request", () => {
    const { doc, script } = parse(html());
    expect(script?.textContent ?? "", "inline boot script includes the slow-load status").toContain(
      stillLoading,
    );
    expect(script?.getAttribute("nonce")).toBe(NONCE_PLACEHOLDER);
    expect(script?.hasAttribute("src")).toBe(false);
    expect(doc.querySelector('script[src]:not([type="module"])')).toBeNull();
  });

  it("updates the same live status at 4000 ms", () => {
    const { doc, script } = parse(html());
    const status = doc.querySelector(statusSelector);
    startBoot(doc, script);
    vi.advanceTimersByTime(3999);
    expect(status?.textContent).toBe(loading);
    vi.advanceTimersByTime(1);
    expect(status?.textContent, "boot status at 4000 ms").toBe(stillLoading);
    expect(doc.querySelector(statusSelector)).toBe(status);
  });

  it("leaves both the detached shell and the mounted app's status alone", () => {
    const { doc, script } = parse(html());
    const status = doc.querySelector(statusSelector);
    startBoot(doc, script);
    vi.advanceTimersByTime(3999);
    const mountedStatus = doc.createElement("p");
    mountedStatus.setAttribute("role", "status");
    mountedStatus.textContent = "Entries loaded";
    doc.getElementById("root")!.replaceChildren(mountedStatus);
    vi.advanceTimersByTime(1);
    expect(mountedStatus.textContent).toBe("Entries loaded");
    expect(status?.textContent).toBe(loading);
  });
});
