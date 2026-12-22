import assert from "node:assert/strict";
import test from "node:test";
import { loadDistribution } from "./coordinates.mjs";
import { mapSpecifier } from "./coordinates.mjs";
import { internalLabel, isSourceFile, moduleSpecifiers, publishedMention, rewriteGuidance, rewriteProse, rewriteText } from "./rewrite-specifiers.mjs";

const dist = loadDistribution();

test("every module-specifier position is rewritten, and nothing else is", () => {
  const source = [
    '/** import { x } from "@omega/server"; npm i @omega/core */',
    'import a from "@omega/core";',
    "export * from '@omega/memory/stores';",
    'import "@omega/studio-protocol";',
    'const lazy = await import("@omega/sdk");',
    'type T = import("@omega/core/testing").Scripted;',
    'const req = require("@omega/core");',
    'declare module "@omega/studio-ui" { export const x: 1; }',
    'const label = "@omega/cli/chat/memory-tools";',
    'const pattern = /from "@omega\\/server"/;'
  ].join("\n");
  const result = rewriteText(dist, source);
  assert.deepEqual(
    result.changed.map((entry) => entry.to),
    ["@future-agi/omega-core", "@future-agi/omega-memory/stores", "@future-agi/omega-studio-protocol", "@future-agi/omega-sdk", "@future-agi/omega-core/testing", "@future-agi/omega-core", "@future-agi/omega-studio-ui"]
  );
  assert.match(result.text, /import \{ x \} from "@omega\/server"; npm i @omega\/core \*\//, "the comment is left alone");
  assert.match(result.text, /"@omega\/cli\/chat\/memory-tools"/, "a string label is left alone");
  assert.match(result.text, /\/from "@omega\\\/server"\//, "a regex literal is left alone");
  assert.equal(moduleSpecifiers(result.text).filter((entry) => entry.specifier.startsWith("@omega/")).length, 0);
  assert.ok(result.labels >= 3);
});

test("an import of an @omega package that is not shipped stops the staging", () => {
  assert.throws(() => rewriteText(dist, 'import { x } from "@omega/server";'), /not a shipped package/);
});

test("only JavaScript and declaration files are rewritten", () => {
  for (const file of ["a.js", "a.mjs", "a.cjs", "a.d.ts", "a.d.mts"]) assert.equal(isSourceFile(file), true, file);
  for (const file of ["a.json", "a.md", "a.ts.map", "a.css"]) assert.equal(isSourceFile(file), false, file);
});

test("what a reader sees is rewritten: comments and prose strings; a bare label is data and stays", () => {
  const source = [
    "/**",
    ' * Use `@omega/core` (or `@omega/core/testing`) here; the daemon lives in the private `@omega/server`.',
    ' * @example import { runAgent } from "@omega/core";',
    " */",
    'export const BROWSER = "Pass a provider (for example one from @omega/browser-tools-provider).";',
    'export const template = `import { OmegaRuntime } from "@omega/core";\nconst x = 1;\n`;',
    'export const scope = { name: "@omega/core" };',
    'export const source = "@omega/core/subagents";',
    "// a trailing note about @omega/memory"
  ].join("\n");
  const result = rewriteProse(dist, source, "x.js");
  assert.equal(result.comments, 5);
  assert.equal(result.strings, 2);
  assert.match(result.text, /Use `@future-agi\/omega-core` \(or `@future-agi\/omega-core\/testing`\) here; the daemon lives in the private `omega-internal:server`/);
  assert.match(result.text, /@example import \{ runAgent \} from "@future-agi\/omega-core";/);
  assert.match(result.text, /one from @future-agi\/omega-browser-tools-provider\)/);
  assert.match(result.text, /import \{ OmegaRuntime \} from "@future-agi\/omega-core";\nconst x = 1;/);
  assert.match(result.text, /name: "@omega\/core" \}/, "an OpenTelemetry scope name is left as it is");
  assert.match(result.text, /"@omega\/core\/subagents"/, "a provenance label is left as it is");
  assert.match(result.text, /a trailing note about @future-agi\/omega-memory/);
});

test("declaration files are rewritten the same way, string literal types included", () => {
  const dts = '/** From `@omega/sdk`. */\nexport declare const MESSAGE = "Hosted providers come from @omega/sandbox-hosted-provider";\n';
  const result = rewriteProse(dist, dts, "x.d.ts");
  assert.equal(result.text, '/** From `@future-agi/omega-sdk`. */\nexport declare const MESSAGE = "Hosted providers come from @future-agi/omega-sandbox-hosted-provider";\n');
});

test("an unpublished package gets a label no package manager can install", () => {
  assert.equal(publishedMention(dist, "@omega/cli"), "@future-agi/omega");
  assert.equal(publishedMention(dist, "@omega/studio-ui"), "@future-agi/omega-studio-ui");
  assert.equal(publishedMention(dist, "@omega/managed-client/x"), "omega-internal:managed-client/x");
  assert.equal(internalLabel("bench"), "omega-internal:bench");
  assert.ok(!/^(@[a-z0-9-]+\/)?[a-z0-9._-]+$/.test(internalLabel("bench")), "not a valid npm name");
});

test("install guidance naming a shipped package is staged under its published name; labels and unshipped names are left", () => {
  const source = [
    'export const meta = { roomProvider: { package: "@omega/core", "packageName": "@omega/core/testing" } };',
    'export const label = { scope: "@omega/core", id: "@omega/core/subagents" };',
    'export const unshipped = { package: "@omega/not-a-shipped-package" };',
    'export const prose = { package: "install @omega/core first" };',
    ""
  ].join("\n");
  const result = rewriteGuidance(dist, source, "index.js");
  assert.equal(result.guidance, 2);
  assert.ok(result.text.includes(`package: "${mapSpecifier(dist, "@omega/core")}"`));
  assert.ok(result.text.includes(`"packageName": "${mapSpecifier(dist, "@omega/core/testing")}"`));
  assert.ok(result.text.includes('scope: "@omega/core", id: "@omega/core/subagents"'), "a label under another key is data and stays");
  assert.ok(result.text.includes('package: "@omega/not-a-shipped-package"'), "an unshipped name is left for the lint to refuse");
  assert.ok(result.text.includes('package: "install @omega/core first"'), "a sentence is prose, not a bare name");
  assert.deepEqual(rewriteGuidance(dist, "export const x = 1;\n", "index.js"), { text: "export const x = 1;\n", guidance: 0 });
});
