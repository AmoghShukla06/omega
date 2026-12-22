// Tests for the model-vendor page generator.
//
//   node --test scripts/docs/generators/model-vendor-pages.test.mjs
//
// The generator reads the built @omega/core, so these tests need `pnpm build` first.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { REPO_ROOT } from "../lib.mjs";
import { DATA, DIRECTORY_PAGE, PAGES_DIR, generate, snippetFor } from "./model-vendor-pages.mjs";

const data = JSON.parse(readFileSync(path.join(REPO_ROOT, DATA), "utf8"));
const core = await import("@omega/core");

// What generate() reads besides the vendor pages themselves. A test copies these into a temporary root, so
// it decides what a page on disk holds without touching the real tree.
const INPUTS = [
  DATA,
  "scripts/docs/generators/model-vendor-runs.json",
  "packages/core/src/model-registry/models-dev-providers.ts",
  "packages/core/src/model-registry/models-dev-routes.ts",
  DIRECTORY_PAGE,
  ...data.hosted.map((entry) => `examples/docs/integrations/models/im2/${entry.slug}-custom.ts`)
];
const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function rootWithoutPages() {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-vendor-pages-"));
  roots.push(root);
  for (const relative of INPUTS) {
    if (!existsSync(path.join(REPO_ROOT, relative))) continue;
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, relative), path.join(root, relative));
  }
  return root;
}

/** A hosted page's options table: the open marker, the lines between the markers, the close marker. */
const FIELDS = /(<!-- fields: CreateProviderFromModelOptions -->\n)([\s\S]*?)(\n<!-- \/fields -->)/;
const pageOf = (outputs, slug) => outputs.find((output) => output.path === `${PAGES_DIR}/${slug}.md`).content;

test("every hosted vendor is a routable catalog prefix, so a page can never name a route the router lacks", () => {
  for (const entry of data.hosted) {
    const provider = core.findModelsDevProvider(entry.id);
    assert.ok(provider, `${entry.id} is not in the models.dev snapshot`);
    assert.equal(core.modelsDevRoute(provider).ok, true, `${entry.id} has no route`);
  }
});

test("slugs are unique and every check has a state and a note", () => {
  const slugs = [...data.hosted, ...data.local].map((entry) => entry.slug);
  assert.equal(new Set(slugs).size, slugs.length);
  for (const entry of data.hosted) {
    for (const key of ["baseUrl", "auth", "keyVar", "models"]) {
      const [state, note] = entry.checks[key];
      assert.ok(["verified", "differs", "unverified"].includes(state), `${entry.id}.${key}`);
      assert.ok(note.length > 0);
    }
  }
});

test("generation is deterministic and covers every vendor with a page, a snippet and a live test", async () => {
  const first = await generate(REPO_ROOT, core);
  const second = await generate(REPO_ROOT, core);
  assert.deepEqual(first.outputs, second.outputs);
  const paths = first.outputs.map((output) => output.path);
  for (const entry of [...data.hosted, ...data.local]) {
    assert.ok(paths.includes(`docs/public-docs/integrations/models/${entry.slug}.md`), entry.slug);
    assert.ok(paths.includes(`examples/docs/integrations/models/live/${entry.slug}.ts`), entry.slug);
    assert.ok(paths.includes(`examples/docs/integrations/models/live/${entry.slug}.live.test.ts`), entry.slug);
  }
});

test("a page's include range ends on the snippet's last line", async () => {
  const { outputs } = await generate(REPO_ROOT, core);
  const page = outputs.find((output) => output.path.endsWith("/together.md")).content;
  const snippet = outputs.find((output) => output.path.endsWith("/live/together.ts")).content;
  const lines = snippet.split("\n").length - 1;
  assert.match(page, new RegExp(`together\\.ts#L3-L${lines} -->`));
  assert.ok(page.includes("togetherai:meta-llama/Llama-3.3-70B-Instruct-Turbo"));
});

test("the page's URL, key variable and header are the router's", async () => {
  const { outputs } = await generate(REPO_ROOT, core);
  const facts = JSON.parse(outputs.find((output) => output.path.endsWith("vendor-pages.facts.json")).content);
  const cloudflare = facts.vendors.find((vendor) => vendor.slug === "cloudflare-workers-ai");
  assert.equal(cloudflare.expectedUrl, "https://api.cloudflare.com/client/v4/accounts/acct0000/ai/v1/chat/completions");
  const minimax = facts.vendors.find((vendor) => vendor.slug === "minimax");
  assert.equal(minimax.header, "x-api-key");
  assert.match(minimax.expectedUrl, /\/v1\/messages$/);
  assert.deepEqual(facts.vendors.find((vendor) => vendor.slug === "z-ai").keyEnv, ["ZHIPU_API_KEY", "ZAI_API_KEY"]);
});

test("MiniMax customization retains the catalog Messages protocol", async () => {
  const { outputs } = await generate(REPO_ROOT, core);
  const page = outputs.find((output) => output.path.endsWith("/minimax.md")).content;
  assert.doesNotMatch(page, /need[s]? `chatCompletionsModel` with the base URL above/);
  assert.match(page, /AnthropicMessagesProvider/);
  assert.match(page, /minimax-custom\.ts/);
  assert.match(page, /defaultHeaders/);
  assert.match(page, /thinkingBudget/);
  assert.match(page, /not.*verified.*MiniMax/i);
});

test("the local snippet builds chatCompletionsModel with an empty key", () => {
  const text = snippetFor({ ...data.local[0], kind: "local", name: "X" });
  assert.match(text, /apiKey: ""/);
  assert.match(text, /VLLM_BASE_URL/);
});

test("regenerating a vendor page keeps the table generate-options-tables.mjs wrote in its fields region", async () => {
  const root = rootWithoutPages();
  const rows = [
    "| Name | Type | Required | Default | Description |",
    "| --- | --- | --- | --- | --- |",
    "| `oneKey` | `boolean` | No | — | A field the vendor-page generator does not list itself. |"
  ];
  const written = pageOf((await generate(root, core)).outputs, "together").replace(FIELDS, (_, open, _body, close) => `${open}\n${rows.join("\n")}\n${close}`);
  assert.match(written, /\| `oneKey` \| `boolean` \|/);
  const file = path.join(root, PAGES_DIR, "together.md");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, written);
  assert.equal(pageOf((await generate(root, core)).outputs, "together"), written);
});

test("a vendor page not yet on disk gets an empty fields region, which generate-options-tables.mjs fills", async () => {
  const { outputs } = await generate(rootWithoutPages(), core);
  for (const entry of data.hosted) assert.equal(FIELDS.exec(pageOf(outputs, entry.slug))?.[2], "", entry.slug);
});

test("every hosted vendor page explains oneKey under its fields table: the gateway key, the vendor's own key, false, true and a catalogue miss", async () => {
  const { outputs } = await generate(rootWithoutPages(), core);
  for (const entry of data.hosted) {
    const page = pageOf(outputs, entry.slug);
    const table = page.indexOf("\n<!-- /fields -->\n");
    const limits = page.indexOf("\n## Limits\n");
    assert.ok(table > 0 && limits > table, `${entry.slug}: no fields region before ## Limits`);
    const bullet = page.slice(table, limits).split("\n").find((line) => line.startsWith("- **`oneKey`** "));
    assert.ok(bullet !== undefined, `${entry.slug}: no oneKey bullet under the fields table`);
    // The one-key rule reads the vendor's own key from the variables of its catalog route (models.ts oneKeyVendorKeyEnv).
    const ownKeys = core.modelsDevRoute(core.findModelsDevProvider(entry.id)).keyEnv;
    assert.ok(ownKeys.length > 0, `${entry.slug}: the catalog route names no key variable`);
    for (const fact of [
      "Future AGI Gateway",
      "`AGENTCC_API_KEY`",
      "`apiKey`",
      "`false`",
      "`true`",
      ...ownKeys.map((name) => `\`${name}\``),
      "throws",
      `\`${entry.id}/<model>\``,
      "`ONE_KEY_MODEL_NOT_IN_CATALOGUE`",
      `no fallback to ${entry.name}`
    ]) {
      assert.ok(bullet.includes(fact), `${entry.slug}: the oneKey bullet does not say ${fact}`);
    }
  }
});

test("each page's live= metadata and status line follow the recorded runs: live-pass on the run's date, else the dated experimental label", async () => {
  const { outputs } = await generate(REPO_ROOT, core);
  const runs = JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts/docs/generators/model-vendor-runs.json"), "utf8"));
  for (const entry of [...data.hosted, ...data.local]) {
    const page = pageOf(outputs, entry.slug);
    const meta = page.split("\n")[1];
    const run = runs[entry.slug];
    if (run) {
      assert.ok(meta.endsWith(` live=live-pass live-checked=${run.checkedAt} -->`), `${entry.slug}: ${meta}`);
      assert.ok(page.includes(`**Status:** ${run.text}`) && run.text.includes(run.checkedAt), `${entry.slug}: the status line names the run's date`);
    } else {
      assert.ok(meta.endsWith(` live=experimental-unverified live-checked=${data.liveStatusAsOf} -->`), `${entry.slug}: ${meta}`);
      assert.ok(page.includes(`**Status:** Experimental: not yet verified against the live service (status as of ${data.liveStatusAsOf}).`), entry.slug);
    }
  }
  const directory = outputs.find((output) => output.path === DIRECTORY_PAGE).content;
  assert.match(directory, /\| \[Together AI\]\(together\.md\) .*\| Live, key \(2026-10-08\) \|/);
  assert.match(directory, /\| \[Amazon Nova\]\(amazon-nova\.md\) .*\| Experimental: unverified \(key pending\) \|/);
  assert.match(directory, /\| \[vLLM\]\(vllm\.md\) .*\| Experimental: unverified \(keyless only\) \|/);
});

test("a recorded run without its date stops the generator", async () => {
  const root = rootWithoutPages();
  const file = path.join(root, "scripts/docs/generators/model-vendor-runs.json");
  const runs = JSON.parse(readFileSync(file, "utf8"));
  delete runs.together.checkedAt;
  writeFileSync(file, JSON.stringify(runs));
  await assert.rejects(generate(root, core), /together needs checkedAt/);
});

test("ai21 and perplexity emit text-only streaming snippets and localai uses the recorded image tag", async () => {
  const { outputs } = await generate(REPO_ROOT, core);
  for (const slug of ["ai21", "perplexity"]) {
    const snippet = outputs.find((output) => output.path.endsWith(`/live/${slug}.ts`)).content;
    const page = pageOf(outputs, slug);
    assert.doesNotMatch(snippet, /tools:\s*\[add\]/, `${slug} snippet must omit tools`);
    assert.match(page, /> \[!NOTE\]/, `${slug} page must carry a minimal-example note`);
  }
  const localai = pageOf(outputs, "localai");
  assert.match(localai, /localai\/localai:latest/);
});
