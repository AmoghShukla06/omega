// FI_BASE_URL is the Future AGI API address; FI_TRACES_URL is the trace collector. Omega reads FI_TRACES_URL first
// (packages/core/src/futureagi-tracing.ts). The public docs and the env reference must not tell a self-hoster to point
// FI_BASE_URL at the collector, because the Future AGI SDKs in the same shell then send their API calls to it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const docsRoot = join(root, "docs/public-docs");
const read = (path) => readFileSync(join(root, path), "utf8");

/** Every Markdown page under docs/public-docs, except the release notes, which record what shipped at the time. */
const pages = (dir = docsRoot) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === "releases" || entry.name === "node_modules" ? [] : pages(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });

const COLLECTOR = /collector|:4318\b/i;

test("fi-traces-url: no docs line ties FI_BASE_URL to the collector without naming FI_TRACES_URL", () => {
  const offenders = [];
  for (const path of pages()) {
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, index) => {
        if (
          line.includes("FI_BASE_URL") &&
          COLLECTOR.test(line) &&
          !line.includes("FI_TRACES_URL")
        ) {
          offenders.push(`${relative(root, path)}:${index + 1}`);
        }
      });
  }
  assert.deepEqual(offenders, []);
});

test("fi-traces-url: no docs line says to set FI_BASE_URL to a collector", () => {
  const offenders = [];
  for (const path of pages()) {
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, index) => {
        if (
          /set `?FI_BASE_URL`? to (?:your own |your |the )?collector/i.test(line) ||
          /FI_BASE_URL=\S*:4318/.test(line)
        ) {
          offenders.push(`${relative(root, path)}:${index + 1}`);
        }
      });
  }
  assert.deepEqual(offenders, []);
});

test("fi-traces-url: every Self-hosted tracing callout points FI_TRACES_URL, not FI_BASE_URL, at the collector", () => {
  const callouts = pages().flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("> **Self-hosted tracing:**"))
      .map((line) => ({ path: relative(root, path), line })),
  );
  assert.ok(callouts.length >= 8, `found ${callouts.length} callouts`);
  for (const { path, line } of callouts) {
    assert.ok(
      line.includes("set `FI_TRACES_URL` to your own collector"),
      `${path}: callout names FI_TRACES_URL`,
    );
    assert.ok(
      !line.includes("FI_BASE_URL"),
      `${path}: callout does not send FI_BASE_URL to the collector`,
    );
  }
});

test("fi-traces-url: the env reference and its source describe FI_BASE_URL as the API and FI_TRACES_URL as the collector", () => {
  const descriptions = JSON.parse(read("scripts/docs/env-descriptions.json"));
  const find = (name) => {
    for (const value of Object.values(descriptions)) {
      if (value && typeof value === "object" && value[name]) return value[name].description;
    }
    return descriptions[name]?.description;
  };
  const base = find("FI_BASE_URL");
  const traces = find("FI_TRACES_URL");
  assert.ok(base && traces, "both variables are described");
  assert.ok(
    !COLLECTOR.test(base.replace(/`FI_TRACES_URL`[^.]*\./g, "")),
    "FI_BASE_URL is not described as the collector",
  );
  assert.ok(base.includes("API"), "FI_BASE_URL is described as the API address");
  assert.ok(
    traces.includes("http://localhost:4318"),
    "FI_TRACES_URL names the Compose collector port",
  );

  const env = read("docs/public-docs/reference/env.md");
  const row = (name) => env.split("\n").find((line) => line.startsWith(`| \`${name}\` |`));
  assert.ok(
    row("FI_BASE_URL")?.includes(base),
    "env.md FI_BASE_URL row matches env-descriptions.json",
  );
  assert.ok(
    row("FI_TRACES_URL")?.includes(traces),
    "env.md FI_TRACES_URL row matches env-descriptions.json",
  );
});

test("fi-traces-url: the Future AGI integration page lists FI_TRACES_URL in its configuration table", () => {
  const page = read("docs/public-docs/integrations/observability/futureagi.md");
  const traces = page.split("\n").find((line) => line.startsWith("| `FI_TRACES_URL` |"));
  assert.ok(traces, "a FI_TRACES_URL row exists");
  assert.ok(traces.includes("http://localhost:4318"));
  const base = page.split("\n").find((line) => line.startsWith("| `FI_BASE_URL` |"));
  assert.ok(
    base && !base.includes("4318") && base.includes("API"),
    "the FI_BASE_URL row describes the API address",
  );
  assert.ok(
    page.includes(
      "- **Environment variables:** `FI_API_KEY`, `FI_SECRET_KEY`, `FI_TRACES_URL`, `FI_BASE_URL`",
    ),
  );
});
