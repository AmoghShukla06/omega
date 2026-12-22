// @vitest-environment jsdom
import { expect, it } from "vitest";
import { indexHtml, NONCE_PLACEHOLDER } from "../../build/app-bundle.mjs";

// The page's index.html as the build writes it (e2e/cold-load-shell.spec.ts reads the built file too).
it("puts a nonce-styled loading frame in the page's HTML without adding requests", () => {
  const html = indexHtml("main-TEST.js", "main-TEST.css");
  const doc = new DOMParser().parseFromString(html, "text/html");
  const frame = doc.querySelector("#root > .studio-boot");
  expect(
    frame?.querySelector('[role="status"]')?.textContent,
    "static loading status inside #root",
  ).toBe("");
  expect(frame?.querySelector("header"), "static header inside #root").toBeTruthy();
  expect(doc.querySelector('script[type="module"]')?.hasAttribute("async")).toBe(false);

  const styles = [...doc.querySelectorAll("style")];
  expect(styles).toHaveLength(1);
  expect(styles[0]?.getAttribute("nonce")).toBe(NONCE_PLACEHOLDER);
  expect(styles[0]?.textContent).not.toMatch(/url\s*\(|@import\b/i);
  expect(doc.querySelector("img, [style]")).toBeNull();
  expect(
    [...doc.querySelectorAll("link")].map((link) => [link.rel, link.getAttribute("href")]),
  ).toEqual([
    ["icon", "data:,"],
    ["stylesheet", "/assets/main-TEST.css"],
  ]);
});
