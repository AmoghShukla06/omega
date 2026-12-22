import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { validateReadmeBenchmarkClaims } from "./benchmark-claims-guard.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const page = (path) => readFileSync(join(root, "docs/public-docs", `${path}.md`), "utf8");

// These assertions pin corrections to public claims, not runtime behavior.
test("H614-CORE-DOC-02: provider-string guidance includes native routes", () => {
  for (const path of ["get-started/first-real-model", "get-started/quickstart", "concepts/portability"]) {
    const text = page(path);
    assert.match(text, /ollama:/);
    assert.match(text, /vertex:/);
    assert.doesNotMatch(text, /have no `vendor:` prefix|need a provider object instead of a string|endpoints with no prefix/);
  }
});

test("H614-CORE-DOC-03: budgeted cost is accounting, not a vendor invoice", () => {
  const text = page("get-started/first-real-model");
  assert.doesNotMatch(text, /token counts and `costUsd` are what the vendor reported/);
  assert.match(text, /conservative.*estimate/i);
  assert.match(text, /not.*invoice/i);
});

test("H614-CORE-DOC-05: the billed defaults name Anthropic context management and its opt-out", () => {
  const table = page("get-started/first-real-model").split("### Billed defaults")[1]?.split("\n## ")[0] ?? "";
  assert.match(table, /^\| Context management[^\n]*`providerDefaults: \{ contextManagement: false \}`[^\n]*\|$/m);
  assert.match(table, /compact/i);
  const caution = page("get-started/quickstart").split("## Run it on a real model")[1]?.split("\n## ")[0] ?? "";
  assert.match(caution, /> \[!CAUTION\][^]*context management/i);
});

test("H614-CORE-DOC-04: regression coverage is bounded to matching IDs", () => {
  const text = page("concepts/self-improvement");
  assert.match(text, /unmatched/);
  assert.match(text, /identical, complete/);
  assert.doesNotMatch(text, /the gate refuses any regression/);
});

test("H614-HOWTO-A-02: Vertex batch command overrides an inherited named model", () => {
  const text = page("how-to/models/run-the-cookbook-on-your-provider");
  assert.doesNotMatch(text, /ignores `OMEGA_LIVE_MODEL`/);
  const command = [...text.matchAll(/`([^`]*node examples\/cookbook\/run-all\.mjs --live)`/g)]
    .map((match) => match[1]).find((value) => value.includes("OMEGA_VERTEX_CREDS="));
  assert.ok(command, "the guide must retain its Vertex batch command");
  const assignments = Object.fromEntries([...command.matchAll(/\b(OMEGA_[A-Z_]+)=([^\s]+)/g)]
    .map((match) => [match[1], match[2]]));
  const fixture = mkdtempSync(join(tmpdir(), "omega-cookbook-env-"));
  try {
    const cookbook = join(fixture, "examples/cookbook");
    mkdirSync(join(cookbook, "01-selection"), { recursive: true });
    mkdirSync(join(cookbook, "_shared"), { recursive: true });
    mkdirSync(join(fixture, "scripts/lib"), { recursive: true });
    writeFileSync(join(cookbook, "run-all.mjs"), readFileSync(join(root, "examples/cookbook/run-all.mjs")));
    writeFileSync(join(cookbook, "_shared/live-gate.mjs"), readFileSync(join(root, "examples/cookbook/_shared/live-gate.mjs")));
    writeFileSync(join(fixture, "scripts/lib/no-sign-in-preload.mjs"), "// This fixture has no model or tool code.\n");
    writeFileSync(join(cookbook, "01-selection/index.mjs"), 'console.log("SELECTED=" + process.env.OMEGA_LIVE_MODEL);\n');
    const result = spawnSync(process.execPath, [join(cookbook, "run-all.mjs"), "--live", "--verbose"], {
      cwd: fixture,
      env: { PATH: process.env.PATH, OMEGA_LIVE_MODEL: "openai:gpt-4o-mini", ...assignments },
      encoding: "utf8", timeout: 10_000
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /SELECTED=vertex:gemini-3\.5-flash/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("H614-HOWTO-A-03: write paths already have default screening", () => {
  const text = page("how-to/memory/keep-secrets-out-of-memory");
  assert.doesNotMatch(text, /neither screens by itself/);
  assert.match(text, /`omega memory put`.*default gate/);
});

test("H614-HOWTO-A-04: native Vertex audio is route-specific", () => {
  const text = page("how-to/models/send-images-and-files");
  assert.doesNotMatch(text, /No built-in model provider takes audio/);
  assert.match(text, /native audio/);
  assert.match(text, /live-vendor/);
});

test("H614-HOWTO-A-05: local and Vertex prefixes are not excluded", () => {
  assert.doesNotMatch(page("how-to/models/switch-providers"), /Those have no model-string prefix/);
});

test("H614-HOWTO-A-06: expiry describes operational notes, not learned outcomes", () => {
  const text = page("how-to/memory/expire-stale-facts");
  assert.doesNotMatch(text, /learns from a failed tool call|what an agent learned from a failure/);
  assert.match(text, /operational note/);
});

test("H614-DHB-03: full scorer marks do not imply text equality", () => {
  const text = page("how-to/production/write-a-model-graded-judge");
  assert.doesNotMatch(text, /strict exact-match only/);
  assert.match(text, /normalizedEqualityScorer/);
  assert.match(text, /same distinct tokens/);
});

test("H614-DHB-04: maxMembers limits concurrency, not total units", () => {
  const text = page("how-to/multi-agent/scale-workers-elastically");
  assert.doesNotMatch(text, /At most 8 units run per round/);
  assert.match(text, /separate.*total-unit/);
});

test("H614-DHB-05: single-recoverer warning is for custom non-atomic stores", () => {
  const text = page("how-to/workflows/scale-out-workers");
  assert.match(text, /compare-and-set/);
  assert.match(text, /custom stores without.*`recoverStale`/);
  assert.doesNotMatch(text, /or more than one worker recovers\./);
});

test("H614-DHB-06: eval recording is opt-in", () => {
  const text = page("how-to/production/write-an-eval-suite");
  assert.doesNotMatch(text, /keeps no record of its runs/);
  for (const option of ["--record-run", "--eval-store", "--label", ".omega/evals.json"]) assert.ok(text.includes(option));
});

test("H614-DHB-07: fresh plugin fingerprints include dist", () => {
  const text = page("how-to/tools/install-a-plugin");
  assert.doesNotMatch(text, /an edit under `dist\/` or `node_modules\/` passes/);
  assert.match(text, /editing `dist\/` fails/);
});

test("H614-DOTH-02: provider inference and offline release validation differ", () => {
  for (const path of ["orchestration/shared-state", "tutorials/coding-agent", "tutorials/research-assistant"]) {
    const text = page(path);
    assert.match(text, /ollama:/);
    assert.match(text, /vertex:/);
    assert.doesNotMatch(text, /are not model-string prefixes|need a provider object instead of a string/);
  }
  assert.match(page("tutorials/ship-to-production"), /empty environment/);
});

test("H614-DOTH-03: skills are selected eagerly by the application", () => {
  const text = page("tutorials/agent-skills");
  assert.doesNotMatch(text, /loads it when the task needs it/);
  assert.match(text, /application selects.*full instructions/);
});

test("H614-DOTH-04: tutorial tick is not an OSS daemon service", () => {
  const text = page("tutorials/inbox-assistant");
  assert.doesNotMatch(text, /The CLI also has a schedule daemon/);
  assert.match(text, /no public OSS schedule-daemon/);
});

test("H614-DOTH-05: schema repair describes the bound, not efficacy", () => {
  const text = page("tutorials/extract-documents");
  assert.doesNotMatch(text, /One repair turn fixes most replies/);
  assert.match(text, /one repair attempt by default/);
});

test("H614-DOTH-06: when-to-use is an error in ordinary checks", () => {
  const text = page("contributing/docs-quality");
  const warningStart = text.indexOf("### Gates that report warnings");
  assert.ok(text.indexOf("| `when-to-use` |") < warningStart);
  assert.match(text, /unbaselined.*without `--release`/);
});

test("Omega Agents page: Studio runs an omegaAgentEntry", () => {
  const text = page("components/omega-agents");
  const ops = page("components/omega-agents-operations");
  assert.doesNotMatch(text, /Studio has no Omega Agents adapter|no Omega Agents Studio adapter|Has no Omega Agents adapter/);
  assert.doesNotMatch(ops, /Studio has no Omega Agents adapter|no Omega Agents Studio adapter|Has no Omega Agents adapter/);
  assert.match(text, /omegaAgentEntry/);
  const start = ops.indexOf("\n## Studio and observation\n");
  assert.ok(start >= 0, "the operations page must keep its Studio and observation section");
  const nextHeading = ops.indexOf("\n## ", start + 1);
  const studio = nextHeading >= 0 ? ops.slice(start, nextHeading) : ops.slice(start);
  // The manifest shown is a whole omega.studio.json, not one bare entry.
  const manifests = [...studio.matchAll(/`(\{[^`]*"kind": "omega-agent"[^`]*\})`/g)].map((match) => JSON.parse(match[1]));
  assert.ok(manifests.length > 0, "the section must show its omega.studio.json");
  for (const manifest of manifests) {
    assert.ok(Array.isArray(manifest.entries), "omega.studio.json lists its entries under entries");
    for (const entry of manifest.entries) {
      for (const field of ["id", "kind", "module", "export"]) assert.equal(typeof entry[field], "string", field);
    }
  }
  // A keyless module a reader can run: both imports, a defined workspace and the echo model, then omega dev.
  for (const piece of [/"@omega\/agent-harness\/agents"/, /"@omega\/studio-adapter-omega-agents"/, /model: "echo"/,
    /workspaceRoot: import\.meta\.dirname/, /Run `omega dev`/]) assert.match(studio, piece);
  // The adapter is experimental (release/export-stability.json); a ready page that teaches it says so in its callout.
  const callout = text.match(/^> \*\*Experimental package surfaces?:\*\*[^\n]*/m)?.[0] ?? "";
  assert.match(callout, /`@omega\/studio-adapter-omega-agents`/, "the experimental callout must name the Studio adapter the page teaches");
  // The run route refuses breakpoints as invalid (400), so no status code is promised here.
  assert.doesNotMatch(studio, /breakpoints[^.\n]*\b409\b|\b409\b[^.\n]*breakpoints/);
  // Observed execution labels by delegation path; a handoff target's events are labelled main.
  assert.doesNotMatch(studio, /labelled with the agent that emitted it/);
  assert.match(studio, /delegation path: `main`/);
});

test("Other pages: Studio runs an omegaAgentEntry; a handoff target's write is the known issue", () => {
  for (const path of ["deploy/embed-in-a-node-server", "get-started/start"]) {
    const text = page(path);
    assert.doesNotMatch(text, /no (Studio|Omega Agents) adapter/, path);
    assert.match(text, /omegaAgentEntry/, path);
  }
  const issues = page("help/known-issues");
  assert.doesNotMatch(issues, /Studio does not (yet )?attach to Omega Agents runs/);
  // Site claims gate F (activation-001) approved texts, byte-exact: the heading and the gate B specialist sentence.
  assert.match(issues, /^### A handoff target's guarded call cannot be suspended for approval$/m);
  assert.ok(issues.includes("A native handoff target's guarded call is not suspended; without an approval callback returning `true`, it is refused."));
  assert.doesNotMatch(issues, /^### Studio cannot suspend a specialist's guarded call for approval$/m);
  assert.doesNotMatch(issues, /^### A delegated specialist's write cannot wait for a decision$/m);
  // KI-STUDIO-10 retired by a3a51da3: Studio now labels model, tool and approval events with the specialist or the active handoff target.
  assert.doesNotMatch(issues, /events from a native-handoff target are labelled "main"/);
});

// langgraph.json limits: the run-start answer for an assistant the caller's filter hides.
const lgjsonFilterParagraph = () =>
  page("deploy/langgraph-json").split("A returned dict is a metadata filter")[1]?.split("\n\n")[0] ?? "";

test("LGJSON-RUN-START-UNKNOWN-ASSISTANT-422: a hidden or unknown non-UUID assistant answers 422, a UUID-shaped one 404", () => {
  const para = lgjsonFilterParagraph();
  assert.ok(para.length > 0);
  assert.doesNotMatch(para, /gets the 404 of an unknown assistant/);
  assert.match(para, /422/);
  assert.match(para, /Invalid assistant: must be a valid assistant UUID or a registered graph/);
  assert.match(para, /UUID-shaped.{0,80}404|404.{0,80}UUID-shaped/);
});

test("LGJSON-PATH-READ-404-KEPT: path-id assistant reads still answer 404", () => {
  const para = lgjsonFilterParagraph();
  assert.ok(para.length > 0);
  assert.match(para, /reading a graph's assistant, its graph, schemas or subgraphs answers 404/);
});

test("LGJSON-PARA-NO-NEVER-UNTIL: the filter paragraph avoids absolute wording", () => {
  const para = lgjsonFilterParagraph();
  assert.ok(para.length > 0);
  assert.doesNotMatch(para, /\bnever\b/i);
  assert.doesNotMatch(para, /\buntil\b/i);
});

test("LGJSON-PARA-NO-CITATION: the filter paragraph carries no path:line citation", () => {
  const para = lgjsonFilterParagraph();
  assert.ok(para.length > 0);
  assert.doesNotMatch(para, /\b[\w./-]+\.(ts|mjs|js|py|md):\d+/);
});

test("README benchmark section uses honest sealed Dec-2026 evaluations with per-row and collapsed-list labels and zero unverified ranking claims", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const errors = validateReadmeBenchmarkClaims(readme);
  assert.deepEqual(errors, [], errors.join("\n"));
  for (const required of [
    "claude-opus-5-5",
    "43/66",
    "65.15%",
    "167/175",
    "95.43%",
    "92/100",
    "92.00%",
    "0.9619",
    "34/36",
    "94.44%",
    "0.7699",
    "138.6×",
    "not independently audited",
    "long-running, proactive, ever-running",
    "achieve goals and self-improve"
  ]) {
    assert.ok(readme.includes(required), `README.md must contain ${required}`);
  }
});

test("README benchmark claims guard fails closed on unlabelled/unlinked rows, collapsed items, and SOTA/1st/superhuman wording", () => {
  const baseline = readFileSync(join(root, "README.md"), "utf8");
  assert.deepEqual(validateReadmeBenchmarkClaims(baseline), []);

  // 1. Bare ranking / SOTA / superhuman phrases must fail in both table rows and collapsed bullets
  for (const forbidden of [
    "#1 · 85.39%",
    "1st place overall",
    "World SOTA on coding",
    "SOTA memory score",
    "Superhuman GAIA",
    "top of the leaderboard"
  ]) {
    const mutatedTable = baseline.replace("| **65.15%** (`43/66` strict ITT, `v60-k1`; `43/65 = 66.15%` excl. 1 zero-call preflight timeout) |", `| **${forbidden}** |`);
    assert.ok(
      validateReadmeBenchmarkClaims(mutatedTable).length > 0,
      `Expected table mutation with "${forbidden}" to fail`
    );
    const mutatedCollapsed = baseline.replace(
      "  - **LongMemEval-S**",
      `  - **LongMemEval-S** (${forbidden})`
    );
    assert.ok(
      validateReadmeBenchmarkClaims(mutatedCollapsed).length > 0,
      `Expected collapsed-list mutation with "${forbidden}" to fail`
    );
  }

  // 2. Removing both unverified label and public link from a table row must fail; restoring either passes
  const tableRowTarget =
    "Sealed internal Dec-2026 pure single-model run on Grandmaster-tier competitive programming problems (not independently audited; artifacts on request)";
  assert.ok(baseline.includes(tableRowTarget));
  const strippedTable = baseline.replace(
    tableRowTarget,
    "Dec-2026 pure single-model run on Grandmaster-tier competitive programming problems"
  );
  assert.ok(validateReadmeBenchmarkClaims(strippedTable).length > 0);
  const restoredTableWithLabel = strippedTable.replace(
    "Dec-2026 pure single-model run on Grandmaster-tier competitive programming problems",
    "Dec-2026 pure single-model run (not independently verified)"
  );
  assert.deepEqual(validateReadmeBenchmarkClaims(restoredTableWithLabel), []);
  const restoredTableWithUrl = strippedTable.replace(
    "Dec-2026 pure single-model run on Grandmaster-tier competitive programming problems",
    "Dec-2026 pure single-model run (https://example.org/evals/gm100.json)"
  );
  assert.deepEqual(validateReadmeBenchmarkClaims(restoredTableWithUrl), []);

  // 3. Removing both unverified label and public link from a collapsed <details> bullet must fail; restoring either passes
  const collapsedTarget =
    "  - **MAB @262K** (`200/200`): **96% Single-Hop / 62% Multi-Hop** (`+41.00 pp` over C-BM25 on multi-hop; internal evaluation, not independently verified).";
  assert.ok(baseline.includes(collapsedTarget));
  const strippedCollapsed = baseline.replace(
    collapsedTarget,
    "  - **MAB @262K** (`200/200`): **96% Single-Hop / 62% Multi-Hop** (`+41.00 pp` over C-BM25 on multi-hop)."
  );
  assert.ok(validateReadmeBenchmarkClaims(strippedCollapsed).length > 0);
  const restoredCollapsedWithLabel = strippedCollapsed.replace(
    "  - **MAB @262K** (`200/200`): **96% Single-Hop / 62% Multi-Hop** (`+41.00 pp` over C-BM25 on multi-hop).",
    "  - **MAB @262K** (`200/200`): **96% Single-Hop / 62% Multi-Hop** (not independently verified)."
  );
  assert.deepEqual(validateReadmeBenchmarkClaims(restoredCollapsedWithLabel), []);
  const restoredCollapsedWithUrl = strippedCollapsed.replace(
    "  - **MAB @262K** (`200/200`): **96% Single-Hop / 62% Multi-Hop** (`+41.00 pp` over C-BM25 on multi-hop).",
    "  - **MAB @262K** (`200/200`): **96% Single-Hop / 62% Multi-Hop** (https://example.org/evals/mab.json)."
  );
  assert.deepEqual(validateReadmeBenchmarkClaims(restoredCollapsedWithUrl), []);
});

test("README presents Omega as a TypeScript framework with a Python client and framework adapters", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const lines = readme.split("\n");
  const badge = lines.find((line) => line.includes("img.shields.io/badge/TypeScript"));
  assert.ok(badge, "README.md must keep a language badge");
  assert.doesNotMatch(badge.replace(/Python(?: |%20)client/g, ""), /Python/, "the badge may name Python only as a client");
  const taglineIndex = lines.findIndex((line) => line.startsWith("**Omega is the next-generation open-source"));
  assert.ok(taglineIndex !== -1, "README.md must keep its tagline");
  assert.doesNotMatch(lines[taglineIndex], /Python/, "the tagline must not call Omega a Python framework");
  assert.doesNotMatch(readme, /TypeScript (?:and|&) Python framework|SDKs-TypeScript%20%26%20Python/);
  const below = lines.slice(taglineIndex + 1, taglineIndex + 4).join("\n");
  for (const target of ["docs/public-docs/deploy/connect-from-python.md", "docs/public-docs/deploy/frameworks/index.md"]) {
    assert.ok(below.includes(`](${target})`), `the lines under the tagline must link ${target}`);
    assert.ok(existsSync(join(root, target)), `${target} must exist`);
  }
  assert.match(below, /pip install omega-client/);
  assert.match(below, /defined in TypeScript/);
});

test("README and installation docs consistently list live public GA install channels and fail-closed installer", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const install = page("get-started/installation");
  for (const [label, text] of [["README.md", readme], ["installation.md", install]]) {
    assert.doesNotMatch(text, /is publishing next|packages are not on npm/i, label);
    assert.doesNotMatch(text, /install-remote\.sh\s*\|\s*sh\b/, `${label} must not pipe curl directly into sh`);
    for (const channel of [
      "npm i -g @future-agi/omega",
      "npx @future-agi/omega",
      "brew install future-agi/tap/omega",
      "pip install omega-client",
      "ghcr.io/future-agi/omega-",
      "https://github.com/future-agi/omega"
    ]) {
      assert.ok(text.includes(channel), `${label} must document ${channel}`);
    }
  }
});

test("the Python setup steps name python3-venv, python3-pip and uv, and install omega-client from PyPI", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const install = page("get-started/installation");
  const before = install.slice(install.indexOf("## Before you start"), install.indexOf("## Steps"));
  assert.match(before, /^\| Python 3\.10 or later with `venv` and `pip`.*python3-venv python3-pip/mu, "installation.md Before you start must list a Python row naming python3-venv and python3-pip");
  assert.match(before, /^\| \[uv\]\(https:\/\/docs\.astral\.sh\/uv\/\).*python3 -m venv \.venv && \.venv\/bin\/pip install -r requirements\.txt/mu, "installation.md Before you start must list uv with a stdlib fallback");
  const quick = install.slice(install.indexOf("## Quick install"), install.indexOf("## Before you start"));
  assert.ok(quick.includes("python3 -m venv .venv && .venv/bin/pip install omega-client"), "installation.md quick install must carry the venv note");
  assert.match(readme, /python3 -m venv \.venv && \.venv\/bin\/pip install omega-client.*python3-venv/u, "README.md venv hint must name python3-venv");
  const connect = page("deploy/connect-from-python");
  const prereq = connect.slice(connect.indexOf("## Before you start"), connect.indexOf("## Steps"));
  assert.ok(prereq.includes("`pip install omega-client`"), "connect-from-python.md must install the client from PyPI");
  assert.doesNotMatch(prereq, /^Install `sdks\/python\/omega_client`/mu, "connect-from-python.md must not lead with a source install");
  const init = page("reference/cli/init");
  assert.ok(init.includes("python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"), "init.md must give a stdlib fallback for the LangGraph Python starter");
});

test("checkout workspace-resolve preload resolves published @future-agi/omega* names and rejects nonexistent specifiers", () => {
  const ok = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      "./examples/docs/_shared/preload.ts",
      "-e",
      'import { createOmega } from "@future-agi/omega-core"; console.log(typeof createOmega);'
    ],
    { cwd: root, encoding: "utf8", timeout: 15_000 }
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "function");

  const bad = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      "./examples/docs/_shared/preload.ts",
      "-e",
      'await import("@future-agi/omega-nonexistent-package");'
    ],
    { cwd: root, encoding: "utf8", timeout: 15_000 }
  );
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /ERR_MODULE_NOT_FOUND/);
});

test("login docs list exactly the registered OAuth vendors and both Claude subscription routes", () => {
  const text = page("chat/setup-and-login");
  const row = text.split("\n").find((line) => line.startsWith("| `omega login <vendor> --oauth` |"));
  assert.ok(row, "the `omega login <vendor> --oauth` row exists");
  const listed = [...(row.match(/supported OAuth vendor \(([^)]*)\)/)?.[1] ?? "").matchAll(/`([^`]+)`/gu)].map((match) => match[1]);
  // The direct OAuth vendors are the keys of CONNECT_OAUTH_PROVIDERS, no more and no fewer.
  const providers = readFileSync(join(root, "packages/cli/src/connect/providers.ts"), "utf8");
  const start = providers.indexOf("export const CONNECT_OAUTH_PROVIDERS");
  assert.notEqual(start, -1, "CONNECT_OAUTH_PROVIDERS is declared");
  const registry = providers.slice(start, providers.indexOf("\n};", start));
  const registered = [...registry.matchAll(/^ {2}(?:"([a-z0-9-]+)"|([a-z0-9-]+)): \{$/gmu)].map((match) => match[1] ?? match[2]);
  assert.ok(registered.includes("openai"), "the registry parse found the OpenAI entry");
  assert.deepEqual([...listed].sort(), [...registered].sort());
  // Claude Pro/Max signs in through Anthropic's native subscription OAuth or the user's own local Claude Code CLI.
  assert.match(text, /Anthropic Claude Pro\/Max \(native subscription OAuth\)/);
  assert.match(text, /Claude Pro\/Max \(via local Claude Code\)/);
});

test("the coding-agents page calls Omega generally available and names its npm packages", () => {
  const text = page("get-started/coding-agents");
  assert.doesNotMatch(text, /pre-release/i);
  assert.doesNotMatch(text, /`0\.\d+\.\d+`/);
  const lead = text.split("\n## ")[0];
  assert.match(lead, /generally available on npm/);
  for (const name of ["@future-agi/omega`", "@future-agi/omega-core", "@future-agi/omega-sdk"]) assert.ok(lead.includes(name), `the lead names ${name}`);
  const prompt = text.split("<!-- prompt: Build the Omega quickstart with your coding agent -->")[1]?.split("\n```\n")[0] ?? "";
  assert.match(prompt, /generally available on npm/);
  for (const name of ["@future-agi/omega`", "@future-agi/omega-core`", "@future-agi/omega-sdk`"]) assert.ok(prompt.includes(name), `the prompt names ${name.trim()}`);
  assert.match(prompt, /Read its docs\s+before writing code, not your memory\./);
});

test("the omega-core skill and the docs MCP server do not call Omega pre-release", () => {
  const skill = readFileSync(join(root, "skills/omega-core/SKILL.md"), "utf8");
  assert.doesNotMatch(skill, /pre-release|not on npm/i);
  assert.match(skill, /generally available on npm as `@future-agi\/omega` \(the CLI\), `@future-agi\/omega-core`, `@future-agi\/omega-sdk` and the other `@future-agi\/omega-\*` packages/);
  for (const file of ["scripts/docs/mcp/prompts.mjs", "scripts/docs/mcp/protocol.mjs"]) {
    const source = readFileSync(join(root, file), "utf8");
    assert.doesNotMatch(source, /pre-release/i, `${file} calls Omega pre-release`);
    assert.match(source, /Omega changes quickly/, `${file} keeps the prefer-the-docs instruction`);
  }
});

test("README headlines the TrajectDB median on its cohort and describes TrajectDB as a separate Apache-2.0 project", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  assert.deepEqual(validateReadmeBenchmarkClaims(readme), []);
  assert.match(readme, /\*\*1\.94× per-query median\*\*/);
  assert.match(
    readme,
    /\[TrajectDB\]\(https:\/\/github\.com\/future-agi\/trajectdb\) is a separate Apache-2\.0 project in its own repository \(`future-agi\/trajectdb`\), not part of this repository; Omega ships a client for it\./
  );
  assert.doesNotMatch(readme, /TrajectDB[^.\n]*(?:closed-source|private[- ]beta)/i);
  assert.doesNotMatch(readme, /(?:closed-source|private[- ]beta)[^.\n]*TrajectDB/i);
  assert.doesNotMatch(readme, /TrajectDB v1\.12\.0/);

  const headlinedTail = readme.replace("**1.94× per-query median**", "**138.6× Cold P95**");
  assert.notEqual(headlinedTail, readme);
  assert.ok(validateReadmeBenchmarkClaims(headlinedTail).some((e) => /138\.6x needle-query tail/.test(e)));
  const oss = readme.replace(
    "Omega reports frontier sealed internal benchmark evaluations across",
    "We measure the open-source Omega runtime, harnesses, and native Rust TrajectDB across"
  );
  assert.notEqual(oss, readme);
  assert.ok(validateReadmeBenchmarkClaims(oss).some((e) => /open-source Omega runtime/.test(e)));
});

test("README benchmark guard reads the Sealed internal evaluations section, not the nav link to it", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  assert.deepEqual(validateReadmeBenchmarkClaims(readme), []);
  // A nav-bar link that names the section ahead of its heading must not
  // become the start of the validated slice.
  const withNavLink = `[Sealed internal evaluations](#frontier-benchmarks)\n\n## Intro\n\n${readme}`;
  assert.deepEqual(validateReadmeBenchmarkClaims(withNavLink), []);
});
