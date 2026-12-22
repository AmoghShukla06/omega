import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// A page that names the version Omega is at now states it with a count token,
// <!-- n: version:@omega/cli -->X<!-- /n -->, never a typed number. The site and
// GitHub render the token as X; this test pins X to the CLI's package.json, so a release
// that bumps the version fails here until every current-version line says the new one.
// node scripts/docs/generators/claims.mjs rewrites the tokens after a bump.

const root = fileURLToPath(new URL("../../", import.meta.url));
const docsRoot = join(root, "docs/public-docs");
const cliVersion = JSON.parse(
  readFileSync(join(root, "packages/cli/package.json"), "utf8"),
).version;
const TOKEN = /<!--\s*n:\s*(version:[\w.@/-]+)\s*-->(.*?)<!--\s*\/n\s*-->/g;
const CLI_TOKEN = "<!-- n: version:@omega/cli -->";

const markdownFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });

// Each line that tells a reader which version is current, by the words that introduce it.
const CURRENT_VERSION_LINES = [
  ["index", "The source tree builds version "],
  ["get-started/migrate/from-crewai", "Omega's packages are version "],
  ["get-started/migrate/from-genkit", "Omega's packages are version "],
  ["get-started/migrate/from-google-adk", "Omega's packages are version "],
  ["get-started/migrate/from-langchain", "Omega's packages are version "],
  ["get-started/migrate/from-langgraph-persistence", "Omega's packages are version "],
  ["get-started/migrate/from-langgraph", "Omega's packages are version "],
  ["get-started/migrate/from-mastra", "Omega's packages are version "],
  ["get-started/migrate/from-openai-agents-sdk", "Omega's packages are version "],
  ["get-started/migrate/from-vercel-ai-sdk", "Omega's packages are version "],
  ["deploy/docker", "Pull a prebuilt GA v"],
  ["help/faq", "under the `@future-agi` scope, each at "],
  ["reference/refusals", "(GA v"],
  [
    "integrations/models/bring-your-own-provider",
    "`@future-agi/omega-model-response-provider`, each at ",
  ],
  ["components/omega-agents", "**Package:** `@future-agi/omega-agent-harness` at "],
  [
    "get-started/migrate/memory-from-mem0-and-others",
    "Omega memory itself is the `@future-agi/omega-memory` package at ",
  ],
];

test("current-version lines state the version through the version:@omega/cli token", () => {
  for (const [slug, lead] of CURRENT_VERSION_LINES) {
    const text = readFileSync(join(docsRoot, `${slug}.md`), "utf8");
    assert.ok(text.includes(lead), `${slug}.md no longer has the line that starts "${lead}"`);
    assert.ok(
      text.includes(`${lead}${CLI_TOKEN}`),
      `${slug}.md: "${lead}" must be followed by ${CLI_TOKEN}<version><!-- /n -->, not a typed version`,
    );
  }
});

test("every version:@omega/cli token in the public docs says the CLI's package.json version", () => {
  const stale = [];
  for (const file of markdownFiles(docsRoot)) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        for (const match of line.matchAll(TOKEN)) {
          if (match[1] === "version:@omega/cli" && match[2].trim() !== cliVersion)
            stale.push(`${relative(root, file)}:${index + 1} says ${match[2].trim()}`);
        }
      });
  }
  assert.deepEqual(
    stale,
    [],
    `packages/cli/package.json is ${cliVersion}: run node scripts/docs/generators/claims.mjs, which rewrites these tokens`,
  );
});

test("no page types the current version into the phrases these lines use", () => {
  const typed =
    /(?:builds version|packages are version|prebuilt GA|each at|package at) `?v?\d+\.\d+\.\d+/;
  const offenders = [];
  for (const file of markdownFiles(docsRoot)) {
    if (relative(docsRoot, file).startsWith("releases/")) continue;
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        if (typed.test(line)) offenders.push(`${relative(root, file)}:${index + 1}`);
      });
  }
  assert.deepEqual(offenders, []);
});

// An install line or package name that pins `@future-agi/omega-*@X.Y.Z` goes stale at the next
// release (omega-agents and the mem0 guide said @0.1.0, which npm never published). Name the
// package without a version, or state the version with the token. Exempt: releases/ (history),
// reference/packages/ (generated publication receipts) and the private workspace root that
// pnpm prints in script banners (the Installation pack:cli sample, pinned by pack-cli.test.mjs).
test("no page pins a typed version on an @future-agi/omega package", () => {
  const pinned = /@future-agi\/omega(?:-[a-z0-9-]+)?@v?\d+\.\d+\.\d+/g;
  const offenders = [];
  for (const file of markdownFiles(docsRoot)) {
    const rel = relative(docsRoot, file);
    if (rel.startsWith("releases/") || rel.startsWith("reference/packages/")) continue;
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        for (const match of line.matchAll(pinned)) {
          if (!match[0].startsWith("@future-agi/omega-workspace@"))
            offenders.push(`${relative(root, file)}:${index + 1} ${match[0]}`);
        }
      });
  }
  assert.deepEqual(offenders, []);
});
