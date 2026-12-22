// The memory write gate refuses notes holding a secret of a recognised shape (packages/memory/src/guards/secret-scan.ts
// detectors and assigned-value rules). It does not recognise every credential: a password made of ordinary words, one
// without a digit, or a short one with few kinds of characters is stored as written (KI OSS-15; cookbook 24's README
// already says a credential of no known shape is stored). So no memory page, recipe or scripted reply may claim that
// memory never stores, writes, saves or keeps credentials or keys.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../../../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");

// A unit is a paragraph, a list item, a heading or a table row, so a claim wrapped across lines is read whole.
// In a source file the comment decoration (`/**`, ` * `, `*/`, `//`) is stripped first and only a blank line ends a
// unit, so a claim wrapped over JSDoc or `//` lines is read whole too (a ` * ` line is not a Markdown list item).
const COMMENT_DECORATION = /^(?:\/\*\*?|\*\/|\*(?=\s|$)|\/\/+)\s*/;
const isSource = (path: string): boolean => /\.(?:[cm]?[jt]sx?)$/.test(path);
const units = (text: string, source = false): Array<[number, string]> => {
  const out: Array<[number, string]> = [];
  let start = 0;
  let lines: string[] = [];
  const flush = () => {
    if (lines.length) out.push([start + 1, lines.join(" ")]);
    lines = [];
  };
  text.split("\n").forEach((line, index) => {
    let trimmed = line.trim();
    if (source) trimmed = trimmed.replace(COMMENT_DECORATION, "").replace(/\s*\*\/$/, "").trim();
    const boundary = !source && (trimmed.startsWith("|") || /^(?:[-*+] |\d+\. |#)/.test(trimmed));
    if (trimmed === "" || boundary) flush();
    if (trimmed === "") return;
    if (!lines.length) start = index;
    lines.push(trimmed);
    if (!source && trimmed.startsWith("|")) flush();
  });
  flush();
  return out;
};
const unitsOf = (file: string): Array<[number, string]> => units(read(file), isSource(file));

const FILES = [
  "docs/public-docs/how-to/memory/keep-secrets-out-of-memory.md",
  "examples/cookbook/22-secret-safe-memory-writer/README.md",
  "examples/cookbook/22-secret-safe-memory-writer/index.mjs",
  "docs/memory/22-faq.md",
  "docs/memory/21-security.md",
  "docs/public-docs/tutorials/chatbot-with-memory.md",
  "examples/docs/tutorials/chatbot-with-memory/replies.ts",
  "docs/memory/llms-full.txt"
];
const ABSOLUTE = /\bnever (?:stores?|writes?|saves?|keeps?|keep) (?:a |any )?(?:credentials?|keys?|secrets?)\b|\bnever writes a credential\b/i;

test("no memory page, recipe or reply claims memory never stores a credential", () => {
  for (const file of FILES) {
    for (const [line, unit] of unitsOf(file)) {
      assert.doesNotMatch(unit, ABSOLUTE, `${file}:${line} makes an absolute no-credential claim: ${unit}`);
    }
  }
});

// "Never persisted", "never reaches the backend" and "never reach disk" hold only for a secret the gate recognises.
const NEVER_LANDS = /\bnever persisted\b|\bnever reach(?:es)? (?:disk|the backend)\b/i;

test("a 'never persisted' statement about secrets is scoped to the secrets the gate recognises", () => {
  for (const file of FILES) {
    for (const [line, unit] of unitsOf(file)) {
      if (NEVER_LANDS.test(unit) && /secret|credential/i.test(unit)) {
        assert.match(unit, /recogni[sz]ed|known shape|known kind/i, `${file}:${line} must scope the claim to recognised secrets: ${unit}`);
      }
    }
  }
});

// RL 1190: putExact, snapshot restores, consolidation writes and temporal envelopes store records as given
// (packages/memory/src/stores/memory-store-write-gate.ts:17-19). A bundle can come from a store built with
// `writeGate: false`, or from a store that predates the gate, so a restore is not described as re-writing only
// records a put already admitted, and the CLI page says the restore is not screened.
test("a snapshot restore is described as unscreened, never as re-writing only admitted records", () => {
  for (const file of ["docs/public-docs/memory/write-guards.md", "docs/public-docs/memory/cli.md", "docs/memory/21-security.md"]) {
    for (const [line, unit] of unitsOf(file)) {
      if (/\brestor/i.test(unit)) {
        assert.doesNotMatch(unit, /\balready admitted\b/i, `${file}:${line} says a restore only re-writes admitted records: ${unit}`);
      }
    }
  }
  const cli = unitsOf("docs/public-docs/memory/cli.md").map(([, unit]) => unit);
  assert.ok(
    cli.some((unit) => /snapshot restore/.test(unit) && /without screening|not screened|unscreened/i.test(unit) && /write gate/i.test(unit)),
    "docs/public-docs/memory/cli.md says a snapshot restore is not screened by the write gate"
  );
});

// The splitter itself, on cookbook 22's header (row 567bbaa91b52ac6906): the bound seal wording, wrapped over
// two JSDoc lines, is one unit and is rejected; site's replacement passes; Markdown list items stay separate units.
test("the unit splitter reads a wrapped comment claim whole and keeps Markdown items apart", () => {
  const header = (claim: string) => `/**\n * Cookbook 22: a secret-safe memory writer.\n *\n${claim}\n *\n */`;
  const seal = header(" * An agent with a `remember` tool that saves notes about the user to long-term memory, and never saves\n * a credential. Omega has two places memory can go, and they are guarded differently:");
  const replaced = header(" * An agent with a `remember` tool that saves notes about the user to long-term memory, and refuses a note\n * that matches a configured secret detector. Omega has two places memory can go, and they are guarded differently:");
  assert.ok(units(seal, true).some(([line, unit]) => line === 4 && ABSOLUTE.test(unit)), "the wrapped seal claim is one unit and is rejected");
  assert.ok(!units(replaced, true).some(([, unit]) => ABSOLUTE.test(unit)), "the replacement passes");
  assert.match(units("// memory never\n// stores credentials\nconst x = 1;", true)[0]![1], ABSOLUTE);
  assert.deepEqual(units("- never stores\n- keys", false).map(([line]) => line), [1, 2]);
});
