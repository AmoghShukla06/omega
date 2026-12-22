import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runChecks } from "../check-public-docs.mjs";
import { slugify } from "../../docs/public-docs/site/lib/slug.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const pages = [
  "README.md",
  "docs/public-docs/chat/index.md",
  "docs/public-docs/concepts/multi-agent-patterns.md",
  "docs/public-docs/concepts/workflow-patterns.md",
  "docs/public-docs/help/troubleshooting/install-and-build.md",
  "docs/public-docs/showcases/community.md",
  "docs/public-docs/reference/connector-catalog.md",
  ...[
    "agent-skills", "browse-the-web", "chatbot-with-memory", "data-analyst",
    "extract-documents", "inbox-assistant", "plan-and-execute", "share-your-agent",
    "supervisor-team"
  ].map((name) => `docs/public-docs/tutorials/${name}.md`)
];

test("merged pages link only to known issues that still exist", () => {
  const issues = readFileSync(new URL("../../docs/public-docs/help/known-issues.md", import.meta.url), "utf8");
  const headings = new Set([...issues.matchAll(/^#{1,6} (.+)$/gm)].map((match) => slugify(match[1])));
  const missing = [];
  for (const page of pages) {
    const markdown = readFileSync(new URL(`../../${page}`, import.meta.url), "utf8");
    for (const match of markdown.matchAll(/known-issues\.md#([^\s)]+)/g)) {
      if (!headings.has(match[1])) missing.push(`${page}: ${match[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});

// These pages came from separate branches. Check their tested sources and locked citations against
// the current checkout together, so moving or replacing a README example cannot strand a tutorial.
for (const page of pages) {
  test(`${page} keeps valid examples, links and reviewed citations after merging`, () => {
    const result = runChecks({ root, paths: [page], noGates: true });
    assert.deepEqual(result.violations, []);
    assert.doesNotMatch(readFileSync(new URL(`../../${page}`, import.meta.url), "utf8"),
      /^(?:<<<<<<< |=======\s*$|>>>>>>> )/m);
  });
}

test("the README carries the provider and tracing contracts into its new structure", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  for (const provider of ["Azure OpenAI", "Amazon Bedrock", "Cohere", "IBM watsonx.ai", "SAP AI Core", "models.dev"]) {
    assert.ok(readme.includes(provider), `missing provider: ${provider}`);
  }
  for (const setting of ["FI_API_KEY", "FI_SECRET_KEY", "OMEGA_FI_TRACING=off", "OMEGA_FI_CAPTURE_CONTENT=true"]) {
    assert.ok(readme.includes(setting), `missing tracing setting: ${setting}`);
  }
  assert.match(readme, /any `vendor:model` string/);
  assert.doesNotMatch(readme, /The CLI sends no telemetry;/);
});

test("the README makes tool approval conditional on policy and the risk threshold", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  assert.match(readme, /approval policy and risk threshold require it/);
  assert.doesNotMatch(readme, /for an annotated tool, your approval handler/);
});

test("memory context docs distinguish automatic orgId writes from tool-supplied records", () => {
  const types = readFileSync(new URL("../../packages/core/src/types.ts", import.meta.url), "utf8");
  const page = readFileSync(new URL("../../docs/public-docs/components/runtime-and-context.md", import.meta.url), "utf8");
  assert.match(types, /automatic memory recall and is stamped on its automatic conversation writes/);
  assert.match(page, /is stamped on its automatic conversation records/);
  assert.match(page, /a record `remember` writes carries only the fields you set/);
  assert.doesNotMatch(types, /runtime does not add it to memory writes/);
  assert.doesNotMatch(page, /runtime does not stamp it on records/);
});

test("callback kind citations point at the current unions, not runtime identity fields", () => {
  const types = readFileSync(new URL("../../packages/core/src/types.ts", import.meta.url), "utf8").split("\n");
  const page = readFileSync(new URL("../../docs/callbacks/README.md", import.meta.url), "utf8");
  const section = page.split("#### 2.1.1 Kinds observed firing")[1]?.split("When these runs were taken")[0] ?? "";
  const citations = [...section.matchAll(/packages\/core\/src\/types\.ts:(\d+)(?:-\d+)?/g)];
  assert.equal(citations.length, 3);
  const starts = citations.map((match) => types[Number(match[1]) - 1]);
  assert.match(starts[0], /export type TraceEventKind/);
  assert.match(starts[1], /export type ModelStreamEventKind/);
  assert.match(starts[2], /\| ModelStreamEventKind/);
});

test("plan-and-execute explains that recall saves solving, but still runs certify", () => {
  const page = readFileSync(new URL("../../docs/public-docs/tutorials/plan-and-execute.md", import.meta.url), "utf8");
  assert.match(page, /a recalled result runs `certify` again/);
  assert.match(page, /rejects it, the node is solved afresh/);
  assert.doesNotMatch(page, /verified without running `certify`/);
});

for (const [name, obsolete] of [
  ["agent-skills", /absent or empty `skills` list means every|names no skills receives every/],
  ["browse-the-web", /`run` replaces any `approveTool`/],
  ["chatbot-with-memory", /no user id recalls every user's|put` with the text as given/],
  ["extract-documents", /parsed only when it is bare JSON|`pattern`, `format` and the combinators are not checked/],
  ["supervisor-team", /risk `medium`, below|`steps` and `tokens` are not enforced|only reads of a charter's/]
]) {
  test(`${name} does not promise the superseded runtime behavior`, () => {
    const page = readFileSync(new URL(`../../docs/public-docs/tutorials/${name}.md`, import.meta.url), "utf8");
    assert.doesNotMatch(page, obsolete);
  });
}
