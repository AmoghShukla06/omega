import { describe, expect, it, vi } from "vitest";

import { extractCrawlLinks } from "./crawl-policy.js";
import { sanitizeHtml } from "./html-sanitize.js";
import { scanSecretsAndPii } from "../guards/secret-scan.js";

vi.setConfig({ testTimeout: 60_000 });

/** Fails when a text four times as long takes far more than four times as long. */
function growsWithTheText(
  read: (text: string) => unknown,
  make: (count: number) => string,
  count = 6_000,
): void {
  const best = (text: string): number => {
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const start = performance.now();
      read(text);
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };
  let seen = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const short = best(make(count));
    const long = best(make(count * 4));
    if (long <= Math.max(8 * short, 25)) return;
    seen += ` ${short.toFixed(1)} -> ${long.toFixed(1)} ms;`;
  }
  expect.fail(`the time grew faster than the text:${seen}`);
}

describe("a very long page or text", () => {
  it("is cleaned in step with its length", () => {
    growsWithTheText(
      (text) => sanitizeHtml(`<title>${text}</title><main>x</main>`),
      (n) => "< ".repeat(n),
    );
  });

  it("gives its links in step with its length", () => {
    growsWithTheText(
      (text) => extractCrawlLinks(text, "https://site.example/"),
      (n) => "<a ".repeat(n),
    );
    growsWithTheText(
      (text) => extractCrawlLinks(text, "https://site.example/"),
      (n) => `<a${" href=x".repeat(n / 20)}`,
    );
  });

  it("is searched for secrets in step with its length", () => {
    growsWithTheText(scanSecretsAndPii, (n) => "-eyJ".repeat(n));
  });
});

describe("what a page gives", () => {
  it("each link once, in any quoting", () => {
    const html = `<a class="x" href="/one">1</a><a href='/two' id=2>2</a><A HREF=/three>3</A><a name="n">none</a><a <a href="/four">4</a>`;
    expect(extractCrawlLinks(html, "https://site.example/")).toEqual(
      ["one", "two", "three", "four"].map((path) => `https://site.example/${path}`),
    );
  });

  it("its title without tags", () => {
    expect(sanitizeHtml("<title>One <b>two</b> < three</title><p>x</p>").title).toBe(
      "One two < three",
    );
  });
});
