/**
 * TRACE-FI — the content-capture default and what the docs say about it.
 *
 * Content capture is opt-in (`OMEGA_FI_CAPTURE_CONTENT=true`). This pins the code default and the
 * public docs, changelog and upgrade notes together, so neither can change without the other.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ContentEncoder } from "./futureagi-content.js";
import { resolveFutureAgiTracingConfig } from "./futureagi-tracing.js";

const REPO = resolve(import.meta.dirname, "../../..");
const KEYS = { FI_API_KEY: "fi-api-key", FI_SECRET_KEY: "fi-secret-key" };
const read = (path: string) => readFileSync(join(REPO, path), "utf8");

function markdownFiles(dir: string): string[] {
  return readdirSync(join(REPO, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(REPO, path)).isDirectory()) return markdownFiles(path);
    return path.endsWith(".md") ? [path] : [];
  });
}

/** The changelog's Unreleased section, where the next release's notes come from. */
function unreleased(changelog: string): string {
  const start = changelog.indexOf("\n## Unreleased\n");
  expect(start, "CHANGELOG.md has an Unreleased section").toBeGreaterThanOrEqual(0);
  const end = changelog.indexOf("\n## ", start + 1);
  return changelog.slice(start, end < 0 ? undefined : end);
}

/** Help/upgrading without its dated sections for releases before the change, which keep their history. */
function upgradingOutsideHistory(page: string): string {
  let text = page;
  for (const heading of [
    "### FutureAgiTraceExporter sends Future AGI's request\n",
    "### Runs trace to Future AGI when its keys are set\n",
  ]) {
    const start = text.indexOf(heading);
    if (start < 0) continue;
    const end = text.indexOf("\n### ", start + heading.length);
    text = text.slice(0, start) + (end < 0 ? "" : text.slice(end));
  }
  return text;
}

// Wording that describes content as sent unless switched off.
const DEFAULT_ON_CLAIMS = [
  /(?<!no )content is sent\b(?! (?:only )?when)/i,
  /(?<!not )\bsent by default\b/i,
  /content is on by default/i,
  /on by default; `OMEGA_FI_CAPTURE_CONTENT=false`/i,
  /unless `(?:OMEGA_FI_CAPTURE_CONTENT=false|captureContent` is `false)`/i,
  /`OMEGA_FI_CAPTURE_CONTENT=false` (?:keeps|sends|to omit)/i,
  /Future AGI tracing sends content(?! when `OMEGA_FI_CAPTURE_CONTENT=true`)/i,
];

describe("Future AGI content capture default", () => {
  it("sends no content unless OMEGA_FI_CAPTURE_CONTENT is true", () => {
    expect(resolveFutureAgiTracingConfig({ ...KEYS })?.captureContent).toBe(false);
    expect(new ContentEncoder({}).capture).toBe(false);
  });

  it("is documented as off, with OMEGA_FI_CAPTURE_CONTENT=true as the opt-in", () => {
    const page = read("docs/public-docs/integrations/observability/futureagi.md");
    expect(page).toContain(
      "| Prompts, answers and tool input and output | opt-in | Off by default;",
    );
    expect(page).toContain(
      "| `OMEGA_FI_CAPTURE_CONTENT` | `true`, `1`, `on`, `yes` or `enabled` sends prompts, answers and tool payloads (redacted) | off (structure, timing, names, token counts and ids only) |",
    );
    expect(read("docs/public-docs/reference/env.md")).toMatch(
      /\| `OMEGA_FI_CAPTURE_CONTENT` \| `true` .*Off by default: when unset or any other value,/,
    );
  });

  it("tells upgraders from 1.0.x in the Unreleased notes and help/upgrading", () => {
    const notes = unreleased(read("CHANGELOG.md"));
    expect(notes).toMatch(
      /Future AGI tracing sends no prompts.*unless `OMEGA_FI_CAPTURE_CONTENT=true`.*Upgrade: set `OMEGA_FI_CAPTURE_CONTENT=true`/,
    );
    const upgrading = read("docs/public-docs/help/upgrading.md");
    expect(upgrading).toContain("### Future AGI traces carry no content unless you turn it on\n");
    expect(upgrading).toContain("(#future-agi-traces-carry-no-content-unless-you-turn-it-on)");
  });

  it("is not described as on by default anywhere in the public docs or the README", () => {
    const pages = [...markdownFiles("docs/public-docs"), "README.md"];
    const claims: string[] = [];
    for (const path of pages) {
      const text = path.endsWith("help/upgrading.md")
        ? upgradingOutsideHistory(read(path))
        : read(path);
      for (const line of text.split("\n")) {
        if (!/Future AGI|OMEGA_FI_CAPTURE_CONTENT|captureContent/.test(line)) continue;
        if (DEFAULT_ON_CLAIMS.some((claim) => claim.test(line)))
          claims.push(`${relative(REPO, join(REPO, path))}: ${line.slice(0, 160)}`);
      }
    }
    expect(claims).toEqual([]);
  });
});
