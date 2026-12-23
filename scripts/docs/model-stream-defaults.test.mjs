// The model stream time limits a page or a help text states are the ones the code applies
// (packages/core/src/model-stream-stall.ts), so a changed default cannot leave an old number behind.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const SOURCE = "packages/core/src/model-stream-stall.ts";
const OPTIONS_PAGE = "docs/public-docs/components/models-and-providers-options.md";
const MODEL_PAGES = join("docs/public-docs", "integrations", "models");
const ENV_DESCRIPTIONS = "scripts/docs/env-descriptions.json";

const source = read(SOURCE);
const constant = (name) => {
  const value = new RegExp(`^export const ${name} = ([\\d_]+);$`, "m").exec(source)?.[1];
  assert.ok(value, `${SOURCE} exports ${name} as a number`);
  return Number(value.replaceAll("_", ""));
};
const LIMITS = [
  {
    names: /\bfirstByteTimeoutMs\b|\bOMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS\b/,
    message: /sent no first byte of its streamed answer within ([\d,.]+) (s)\b/g,
    phrase: /([\d,.]+) (seconds) to the first byte/g,
    hosted: constant("DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS"),
    local: constant("DEFAULT_LOCAL_MODEL_FIRST_BYTE_TIMEOUT_MS"),
  },
  {
    names: /\bstreamIdleTimeoutMs\b|\bOMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS\b/,
    message: /sent nothing for ([\d,.]+) (s) in the middle of its streamed answer/g,
    phrase: /([\d,.]+) (seconds) of silence/g,
    hosted: constant("DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS"),
    local: constant("DEFAULT_LOCAL_MODEL_STREAM_IDLE_TIMEOUT_MS"),
  },
];

const NUMBER = String.raw`([\d][\d,._]*\d|\d)(?: (ms|seconds|s|minutes))?\b`;
const LOCAL = new RegExp(String.raw`\blocal\b[^.;|]*?(?:\bdefaults?\b[^.;|\d]*|: )${NUMBER}`, "gi");
const DEFAULTS = [
  new RegExp(String.raw`${NUMBER}(?: \([^)]*\))? by default\b`, "g"),
  new RegExp(String.raw`\bdefaults?(?: is| to| of|:)? ${NUMBER}`, "gi"),
];
const UNIT_MS = { ms: 1, s: 1000, seconds: 1000, minutes: 60_000 };
const inMs = (number, unit = "ms") => Number(number.replace(/[,_]/g, "")) * UNIT_MS[unit];

/** Every default `line` states for a stream limit it names: what it says and what the code has, in milliseconds. */
function stated(line) {
  const found = [];
  const named = LIMITS.filter((limit) => limit.names.test(line));
  for (const limit of named) {
    for (const match of line.matchAll(LOCAL))
      found.push({ text: match[0], ms: inMs(match[1], match[2]), code: limit.local });
    const rest = line.replace(LOCAL, "");
    for (const pattern of [limit.message, limit.phrase, ...DEFAULTS]) {
      for (const match of rest.matchAll(pattern))
        found.push({ text: match[0], ms: inMs(match[1], match[2]), code: limit.hosted });
    }
  }
  return found;
}
const wrong = (text) =>
  text.split("\n").flatMap((line, at) =>
    stated(line)
      .filter(({ ms, code }) => ms !== code)
      .map(({ text: words, code }) => `line ${at + 1}: "${words}", the code has ${code} ms`),
  );

const pages = readdirSync(join(root, "docs/public-docs"), { recursive: true })
  .filter((file) => file.endsWith(".md") && !file.includes("node_modules"))
  .map((file) => join("docs/public-docs", file))
  // A release's notes state the default of that release.
  .filter((file) => !file.startsWith(join("docs/public-docs", "releases")));

test("model-stream-defaults: every page and variable description states the defaults the code has", () => {
  assert.deepEqual(
    [...pages, ENV_DESCRIPTIONS, SOURCE].flatMap((file) =>
      wrong(read(file)).map((problem) => `${file} ${problem}`),
    ),
    [],
  );
});

test("model-stream-defaults: the options page, the variable descriptions and the model pages state both hosted defaults", () => {
  const modelPages = pages.filter(
    (file) => file.startsWith(MODEL_PAGES) && LIMITS.every((limit) => limit.names.test(read(file))),
  );
  assert.ok(modelPages.length > 0, `${MODEL_PAGES} has pages that name both limits`);
  for (const file of [OPTIONS_PAGE, ENV_DESCRIPTIONS, ...modelPages]) {
    const lines = read(file).split("\n");
    for (const limit of LIMITS) {
      const count = lines
        .filter((line) => limit.names.test(line))
        .flatMap(stated)
        .filter(({ code, ms }) => code === limit.hosted && ms === code).length;
      assert.ok(count > 0, `${file} states ${limit.hosted} ms for ${limit.names.source}`);
    }
  }
});

test("model-stream-defaults: a wrong number is found in each form a page uses", () => {
  const idle = "`streamIdleTimeoutMs`";
  for (const line of [
    `- **${idle}** is the idle limit in milliseconds, 45,000 by default.`,
    `- **${idle}** is the idle limit in milliseconds, 45,000 (a while) by default.`,
    "| `OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS` | The idle limit. Default 45000. |",
    `| \`… sent nothing for 45 s in the middle of its streamed answer\` | | ${idle} |`,
    `| ${idle} | The silence limit; local endpoints default to 301 seconds. |`,
    `| A stream stalls | It stops at ${idle} (local: 299 s). |`,
    `| ${idle} | The silence limit; the default is 2 minutes. |`,
    `\`firstByteTimeoutMs\` and ${idle}: a hosted endpoint gets 60 seconds to the first byte and 45 seconds of silence.`,
  ])
    assert.equal(wrong(line).length, 1, line);
  assert.deepEqual(wrong(`\`timeoutMs\` is 1,000 by default.`), []);
});
