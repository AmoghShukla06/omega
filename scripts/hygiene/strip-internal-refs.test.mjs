import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildPathReferenceRewriter,
  isIdNamedPath,
  planPathRenames,
  runStripInternalRefs,
  stripTrackerIdsFromContent,
  stripTrackerIdsFromLine,
} from "./strip-internal-refs.mjs";

const OME = "OME" + "-";
const OME_LOWER = "ome";
const RL_LOWER = "rl";

test("stripTrackerIdsFromLine removes parenthetical, leading, inline and slash-paired ids cleanly", () => {
  assert.equal(
    stripTrackerIdsFromLine(`// ${OME}1234: keep the explanation`),
    "// keep the explanation",
  );
  assert.equal(
    stripTrackerIdsFromLine(`/** ${OME}74 — the receipt shape. */`),
    "/** the receipt shape. */",
  );
  assert.equal(
    stripTrackerIdsFromLine(`describe("${OME}1254 memory erase", () => {`),
    'describe("memory erase", () => {',
  );
  assert.equal(
    stripTrackerIdsFromLine(`it("preserves order (${OME}2014)", () => {`),
    'it("preserves order", () => {',
  );
  assert.equal(
    stripTrackerIdsFromLine(`  // ${OME}979/${OME}949 census sync: bounded cut.`),
    "  // census sync: bounded cut.",
  );
  assert.equal(stripTrackerIdsFromLine(`const x = 1; // ${OME}1341`), "const x = 1;");
  assert.equal(
    stripTrackerIdsFromLine(`  "reviewed": "2026-11-30 ${OME}1283 triage: test-only"`),
    '  "reviewed": "2026-11-30 triage: test-only"',
  );
  assert.equal(
    stripTrackerIdsFromLine(`// outside the gate files (recorded with ${OME}2610): safe`),
    "// outside the gate files: safe",
  );
  // Preserves line count and leaves non-matching lines untouched
  const clean = "const OMEGA_HOME = '/tmp/omega'; // OME-1 is too short";
  assert.equal(stripTrackerIdsFromLine(clean), clean);
});

test("stripTrackerIdsFromContent is idempotent and preserves exact line count", () => {
  const input = [
    `// ${OME}1234: header note`,
    `export const value = 42; // ${OME}99`,
    `// preserves (${OME}50, ${OME}74) context`,
    "",
  ].join("\n");
  const once = stripTrackerIdsFromContent(input);
  const twice = stripTrackerIdsFromContent(once);
  assert.equal(twice, once);
  assert.equal(once.split("\n").length, input.split("\n").length);
  assert.equal(new RegExp(`${OME}\\d{2,}`).test(once), false);
});

test("isIdNamedPath and planPathRenames detect tracker paths and resolve collisions deterministically", () => {
  const idPathA = `packages/cli/src/chat/orchestration-script-${OME_LOWER}1156-slash.test.ts`;
  const existingPath = "packages/cli/src/chat/orchestration-script-slash.test.ts";
  const rlPath = `packages/cli/src/dev/${RL_LOWER}2203-boot-identity.test.ts`;
  const dirPath = `packages/core/test-support/${OME_LOWER}82-adversary/cases.mjs`;

  assert.equal(isIdNamedPath(idPathA), true);
  assert.equal(isIdNamedPath(rlPath), true);
  assert.equal(isIdNamedPath(dirPath), true);
  assert.equal(isIdNamedPath("packages/core/src/omega-runtime.ts"), false);
  assert.equal(isIdNamedPath("packages/cli/src/url-parser.test.ts"), false);

  const renames = planPathRenames([existingPath, idPathA, rlPath, dirPath]);
  assert.equal(renames.get(idPathA), "packages/cli/src/chat/orchestration-script-slash-2.test.ts");
  assert.equal(renames.get(rlPath), "packages/cli/src/dev/boot-identity.test.ts");
  assert.equal(renames.get(dirPath), "packages/core/test-support/screen-adversary/cases.mjs");
  assert.equal(renames.has(existingPath), false);
});

test("buildPathReferenceRewriter updates ESM imports and full paths", () => {
  const oldFixture = `packages/cli/src/dev/${RL_LOWER}2203-export-confirmation-fixture.ts`;
  const newFixture = "packages/cli/src/dev/export-confirmation-fixture.ts";
  const rewriter = buildPathReferenceRewriter(new Map([[oldFixture, newFixture]]));
  const sample = [
    `import { confirm } from "./${RL_LOWER}2203-export-confirmation-fixture.js";`,
    `// see ${oldFixture}`,
  ].join("\n");
  assert.equal(
    rewriter(sample),
    ['import { confirm } from "./export-confirmation-fixture.js";', `// see ${newFixture}`].join(
      "\n",
    ),
  );
});

test("runStripInternalRefs --check fails before --write and passes after on a temporary git repo", () => {
  const repo = mkdtempSync(join(tmpdir(), "omega-strip-refs-"));
  try {
    const git = (args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    git(["init", "-q"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);

    mkdirSync(join(repo, "src"), { recursive: true });
    const fixtureRel = `src/${RL_LOWER}2203-helper.ts`;
    const testRel = `src/${OME_LOWER}1234-feature.test.ts`;
    writeFileSync(join(repo, fixtureRel), `// ${OME}1234: helper\nexport const ok = true;\n`);
    writeFileSync(
      join(repo, testRel),
      `import { ok } from "./${RL_LOWER}2203-helper.js";\n// verified (${OME}1234)\nexport const check = ok;\n`,
    );
    git(["add", "."]);
    git(["commit", "-q", "-m", "initial"]);

    const before = runStripInternalRefs(repo, { write: false });
    assert.equal(before.clean, false);
    assert.equal(before.modifiedCount, 2);
    assert.equal(before.renamedCount, 2);

    const written = runStripInternalRefs(repo, { write: true });
    assert.equal(written.modifiedCount, 2);
    assert.equal(written.renamedCount, 2);

    assert.equal(existsSync(join(repo, "src/helper.ts")), true);
    assert.equal(existsSync(join(repo, "src/feature.test.ts")), true);
    assert.equal(existsSync(join(repo, fixtureRel)), false);
    assert.equal(existsSync(join(repo, testRel)), false);
    assert.equal(
      readFileSync(join(repo, "src/feature.test.ts"), "utf8"),
      'import { ok } from "./helper.js";\n// verified\nexport const check = ok;\n',
    );

    const after = runStripInternalRefs(repo, { write: false });
    assert.equal(after.clean, true);
    assert.equal(after.modifiedCount, 0);
    assert.equal(after.renamedCount, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("stripTrackerIdsFromLine strips unhyphenated OME and RL tracker ids cleanly", () => {
  const OME_UNHYPH = "OME" + "905";
  const OME_DOC = "OME" + "1012";
  const RL_UNHYPH = "RL" + "1906";
  const RL_HEX = "RL" + "1155";
  const OME_MARK = "OME" + "1286";
  const OME_LOWER_UNHYPH = "ome" + "1160";
  const RL_LOWER_UNHYPH = "rl" + "2203";

  // Test titles and comments strip prefixes and parentheticals without dangling punctuation.
  assert.equal(
    stripTrackerIdsFromLine(`describe("${OME_UNHYPH} bearer gate: sends token", () => {`),
    'describe("bearer gate: sends token", () => {',
  );
  assert.equal(
    stripTrackerIdsFromLine(`  it("${OME_DOC}-DOC-RED-1: crash holds no token", async () => {`),
    '  it("DOC-RED-1: crash holds no token", async () => {',
  );
  assert.equal(
    stripTrackerIdsFromLine(`    "${OME_UNHYPH}-BEARER-RUNHISTORY-MANAGED: %s: no token",`),
    '    "BEARER-RUNHISTORY-MANAGED: %s: no token",',
  );
  assert.equal(
    stripTrackerIdsFromLine(`  it("literal splits stay isolated (${RL_UNHYPH} r2)", async () => {`),
    '  it("literal splits stay isolated", async () => {',
  );
  assert.equal(
    stripTrackerIdsFromLine(`// Literal split guard (${RL_UNHYPH} r2). Captured at load.`),
    "// Literal split guard. Captured at load.",
  );
  assert.equal(
    stripTrackerIdsFromLine(`// header (row ${RL_HEX}-567bbaa91b52ac6906): wrapped`),
    "// header (row 567bbaa91b52ac6906): wrapped",
  );
  assert.equal(
    stripTrackerIdsFromLine(
      `/** every text holds the marker ${OME_MARK}, and none may be shown. */`,
    ),
    "/** every text holds the marker, and none may be shown. */",
  );
  assert.equal(
    stripTrackerIdsFromLine(" * identifiers (`a00911`, `" + OME_LOWER + "-2453`) and numbers"),
    " * identifiers (`a00911`, `ref-2453`) and numbers",
  );
  // Data strings and regex literals substitute case- and separator-preserving neutral tokens.
  assert.equal(stripTrackerIdsFromLine(`const MARK = "${OME_MARK}";`), 'const MARK = "REF1286";');
  assert.equal(
    stripTrackerIdsFromLine(
      `const dir = mkdtempSync(path.join(tmpdir(), "omega-${OME_LOWER_UNHYPH}-"));`,
    ),
    'const dir = mkdtempSync(path.join(tmpdir(), "omega-ref1160-"));',
  );
  assert.equal(
    stripTrackerIdsFromLine(
      `const dir = mkdtempSync(path.join(tmpdir(), "${RL_LOWER_UNHYPH}-ea-"));`,
    ),
    'const dir = mkdtempSync(path.join(tmpdir(), "ref2203-ea-"));',
  );
  assert.equal(
    stripTrackerIdsFromLine(`const probe = /${RL_LOWER_UNHYPH}-positive-control/g;`),
    "const probe = /ref2203-positive-control/g;",
  );
});

test("stripTrackerIdsFromLine substitutes neutral tokens in non-title data string literals", () => {
  // Paired uppercase input + lowercase expectation (recall-fact-slots shape).
  assert.equal(
    stripTrackerIdsFromLine(
      `expect(rareQueryTokens("Status of ${OME}2453 and order 123456")).toEqual(["${OME_LOWER}-2453", "123456"]);`,
    ),
    `expect(rareQueryTokens("Status of REF-2453 and order 123456")).toEqual(["ref-2453", "123456"]);`,
  );
  // Whole-quoted id and property-value labels (model-wire-own-fields & cplus-flip-gates shapes).
  assert.equal(
    stripTrackerIdsFromLine(
      `    agent: { id: "sample", name: "${OME}271", model: "cohere:command-a-03-2025" },`,
    ),
    `    agent: { id: "sample", name: "REF-271", model: "cohere:command-a-03-2025" },`,
  );
  assert.equal(
    stripTrackerIdsFromLine(
      `  const track = new FakeTrack({ id: "audio", label: "${OME}271 microphone" });`,
    ),
    `  const track = new FakeTrack({ id: "audio", label: "REF-271 microphone" });`,
  );
  assert.equal(
    stripTrackerIdsFromLine(`    name: "${OME}1378 Agent",`),
    `    name: "REF-1378 Agent",`,
  );
  // Parenthesized annotations and prose prefixes in assertion messages still strip cleanly.
  assert.equal(
    stripTrackerIdsFromLine(`expect(result, "fixture (${OME}1045)").toEqual([]);`),
    `expect(result, "fixture").toEqual([]);`,
  );
});

test("reFingerprintGitleaksBaseline remaps renamed file entries 1-to-1 by secret digest", async () => {
  const { chmodSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const { fingerprintOf } = await import("../ci/security/fingerprint.mjs");
  const { reFingerprintGitleaksBaseline } = await import("./regenerate-internal-ref-strip.mjs");

  const root = mkdtempSync(join(tmpdir(), "omega-refp-test-"));
  try {
    const oldRel = `packages/cli/src/${RL_LOWER}1906-boundaries.test.ts`;
    const newRel = "packages/cli/src/boundaries.test.ts";
    mkdirSync(join(root, "packages/cli/src"), { recursive: true });
    mkdirSync(join(root, "scripts/ci/security"), { recursive: true });
    writeFileSync(join(root, newRel), "export const fixture = 1;\n", "utf8");
    writeFileSync(join(root, "scripts/ci/security/gitleaks.toml"), "", "utf8");

    const secretA = "SyntheticAlphaToken1234";
    const secretB = "SYNTHETIC_BETA_ENV_KEY";
    const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
    const oldFpA = fingerprintOf(`generic-api-key:${oldRel}:${sha(secretA)}`);
    const newFpA = fingerprintOf(`generic-api-key:${newRel}:${sha(secretA)}`);
    const oldFpB = fingerprintOf(`generic-api-key:${oldRel}:${sha(secretB)}`);
    const newFpB = fingerprintOf(`generic-api-key:${newRel}:${sha(secretB)}`);
    const untouchedFp = fingerprintOf("generic-api-key:other.ts:" + sha("OtherSecret9999"));

    const baselinePath = join(root, "scripts/ci/security/baseline.json");
    writeFileSync(
      baselinePath,
      JSON.stringify(
        {
          entries: [
            {
              tool: "gitleaks",
              fingerprint: oldFpA,
              rule: "generic-api-key",
              file: newRel,
              reason: "token A",
            },
            {
              tool: "gitleaks",
              fingerprint: oldFpB,
              rule: "generic-api-key",
              file: oldRel,
              reason: "env B",
            },
            {
              tool: "gitleaks",
              fingerprint: untouchedFp,
              rule: "generic-api-key",
              file: "other.ts",
              reason: "keep",
            },
          ],
        },
        null,
        2,
      ) + "\n",
    );

    const fakeGitleaks = join(root, "fake-gitleaks.mjs");
    writeFileSync(
      fakeGitleaks,
      `#!/usr/bin/env node\nconsole.log(JSON.stringify([\n  { RuleID: "generic-api-key", Secret: ${JSON.stringify(secretA)} },\n  { RuleID: "generic-api-key", Secret: ${JSON.stringify(secretB)} }\n]));\nprocess.exit(1);\n`,
      "utf8",
    );
    chmodSync(fakeGitleaks, 0o755);

    const res = reFingerprintGitleaksBaseline({
      repositoryRoot: root,
      renames: new Map([[oldRel, newRel]]),
      gitleaksBin: fakeGitleaks,
      baselinePath,
      configPath: join(root, "scripts/ci/security/gitleaks.toml"),
      write: true,
    });
    assert.equal(res.updatedCount, 2);
    const updated = JSON.parse(readFileSync(baselinePath, "utf8"));
    assert.equal(updated.entries[0].fingerprint, newFpA);
    assert.equal(updated.entries[0].file, newRel);
    assert.equal(updated.entries[1].fingerprint, newFpB);
    assert.equal(updated.entries[1].file, newRel);
    assert.equal(updated.entries[2].fingerprint, untouchedFp);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
