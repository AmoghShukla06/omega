// scripts/release/held-text-lint.mjs: what a published file may and may not say about names a third
// party holds (npm `@omega/*`, PyPI `omega-agents`) and about the internal repository.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadDistribution, npmScope } from "./coordinates.mjs";
import { linkFields, releaseIdentityField, stagedReadme } from "./stage-npm.mjs";
import { HELD_NAME_WARNING, HELD_TEXT_OWED, heldNameUses, lintStagedText, lintText } from "./held-text-lint.mjs";

async function withStage(files, body) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-held-lint-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), text);
    }
    return await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const rules = (file, text, distribution) => lintText(file, text, { distribution }).map((finding) => finding.rule);

test("an install instruction for a held name is refused in every kind of file", () => {
  assert.deepEqual(rules("notes.txt", "Run npm i -g @omega/cli first."), ["install-instruction", "held-mention-in-prose"]);
  assert.ok(rules("chunk.mjs", 'console.log("npx @omega/cli dev");\n').includes("install-instruction"));
  assert.ok(rules("swap.sh", "pip install omega-agents\n").includes("install-instruction"));
  assert.ok(rules("README.md", "uv add omega-agents\n").includes("install-instruction"));
});

test("Markdown names no held package, apart from the one warning a README carries once", () => {
  assert.deepEqual(rules("README.md", `Every Omega package is published under the \`@futureagi\` scope. ${HELD_NAME_WARNING}\n`), []);
  assert.deepEqual(rules("README.md", `${HELD_NAME_WARNING}\n${HELD_NAME_WARNING}\n`), ["held-mention-in-prose", "held-mention-in-prose"], "a second copy is not the warning");
  assert.deepEqual(rules("docs/guide.md", `${HELD_NAME_WARNING}\n`), ["held-mention-in-prose", "held-mention-in-prose"], "only a package README carries it");
  // A changelog that warns in the held names' own words is still a held name a reader sees.
  assert.deepEqual(rules("CHANGELOG.md", "A stranger's `@omega/core` ran on every command.\n"), ["held-mention-in-prose"]);
  assert.deepEqual(rules("CHANGELOG.md", "The bundle never loads a package under the `@omega` npm scope.\n"), []);
});

test("JSON (a manifest's description and keywords) names no held package, in any key or value", () => {
  const manifest = (fields) => JSON.stringify({ name: "@futureagi/omega-sdk", ...fields });
  assert.deepEqual(rules("package.json", manifest({ description: "A facade over the kernels in @omega/core." })), ["held-mention-in-json"]);
  assert.deepEqual(rules("package.json", manifest({ keywords: ["omega-agents"] })), ["held-mention-in-json"]);
  assert.deepEqual(rules("package.json", manifest({ peerDependencies: { "@omega/core": "1.0.0" } })), ["held-mention-in-json"]);
  assert.deepEqual(rules("package.json", manifest({ description: "A facade over the kernels in @futureagi/omega-core." })), []);
  assert.deepEqual(rules("package.json", "{ not json"), ["unreadable-json"]);
});

test("a held name a reader sees in code is refused when staging could not map it; a bare label is data", () => {
  assert.deepEqual(rules("chunks/hub.mjs", 'fail("entries import only node:* and @omega/* packages");\n'), ["unmapped-held-mention"]);
  assert.deepEqual(rules("dist/a.d.ts", "/** Loads any `@omega/…` package. */\nexport declare const a: 1;\n"), ["unmapped-held-mention"]);
  assert.deepEqual(rules("dist/a.js", 'export const scope = { name: "@omega/core", version: "1" }; export const source = "@omega/core/subagents";\n'), []);
  assert.deepEqual(rules("dist/a.js", 'export const M = "Install @futureagi/omega-core to use it.";\n'), []);
});

test("a warning about third-party names that names a published package was turned upside down, and is refused", () => {
  const inverted = "// the scope belongs to an unrelated third party (`@futureagi/omega-core` is published there by someone else)\nexport {};\n";
  assert.deepEqual(rules("held-name-guard.cjs", inverted), ["inverted-warning"]);
  assert.deepEqual(rules("CHANGELOG.md", "A stranger's `@futureagi/omega-core` ran.\n"), ["inverted-warning"]);
  assert.deepEqual(rules("guard.cjs", 'const m = "the @omega npm scope belongs to an unrelated third party. Use @futureagi/omega-core instead.";\n'), []);
});

test("code or a dependency under a held name inside a string is refused, escaped or not; a doc comment is not code", () => {
  for (const text of [
    'return `import { tool } from "@omega/core";\\n`;\n',
    'const src = "import { x } from \\"@omega/sdk\\"";\n',
    "const lazy = \"await import('@omega/memory')\";\n",
    'const pkg = { dependencies: { "@omega/core": "0.0.1" } };\n'
  ]) {
    assert.ok(rules("chunks/a.mjs", text).includes("held-code"), text);
  }
  assert.deepEqual(rules("dist/doc.d.ts", '/**\n * import { runAgent } from "@futureagi/omega-core";\n */\nexport declare function runAgent(): void;\n'), []);
  assert.ok(!rules("dist/doc.js", '// require("@omega/core")\nexport const x = 1;\n').includes("held-code"), "a comment is blanked before the code patterns run");
});

test("generated Python under the held import package is refused; labels that only start with the name are not", () => {
  for (const text of [
    'const line = "from omega_agents.generated_client import build";\n',
    'const toml = "include = [\\"omega_agents*\\"]";\n',
    'const toml = "name = \\"omega-agents\\"";\n',
    'const file = { path: "python/omega_agents/__init__.py" };\n'
  ]) {
    assert.ok(rules("chunks/codegen.mjs", text).includes("held-code"), text);
  }
  assert.deepEqual(rules("chunks/mcp.mjs", 'const client = { clientInfo: { name: "omega-agents", version: "0.0.1" } }; const p = "omega-agents-session/v1";\n'), []);
});

test("install guidance held as data is refused: a package hint, or a generated manifest named under a held name", () => {
  assert.deepEqual(rules("dist/b.js", 'export const L = [{ language: "typescript", packageHint: "@omega/core" }];\n'), ["held-guidance"]);
  assert.deepEqual(rules("dist/b.js", 'export const L = [{ language: "python", packageHint: "omega-agents" }];\n'), ["held-guidance"]);
  assert.deepEqual(rules("dist/c.js", 'JSON.stringify({ name: "@omega/generated-sdk", version: "0.0.0", private: true, scripts: {} });\n'), ["held-generated-package"]);
  assert.deepEqual(rules("dist/c.js", 'JSON.stringify({ name: "omega-generated-sdk", private: true, scripts: {} }); const scope = { name: "@omega/core", version: v };\n'), []);
});

test("ruling-711 CLI coordinates in a staged manifest and README are not repository references", async () => {
  // Pin the collision even when exercising this regression against RC1's distribution config.
  const source = loadDistribution();
  const dist = { ...source, names: { ...source.names, npm: "@future-agi/omega" } };
  const scope = npmScope(dist);
  const files = {
    "package.json": JSON.stringify({ name: dist.names.npm, omegaRelease: releaseIdentityField(dist) }),
    "README.md": stagedReadme(dist, {
      published: dist.names.npm, description: "Omega command-line tools.", kind: "cli", homepage: dist.links.homepage
    })
  };
  for (const [file, text] of Object.entries(files)) {
    assert.deepEqual(lintText(file, text, { scope }), [], file);
  }
  await withStage(files, async (dir) => {
    assert.deepEqual(await lintStagedText(dir, { workspace: dist.ship.cli, scope, owed: [] }), []);
  });
  for (const coordinate of [dist.names.npm, `${dist.names.npm}@0.0.1`, `${dist.names.npm}-core/testing`]) {
    assert.deepEqual(lintText("README.md", `Use \`${coordinate}\`.`, { scope }), [], coordinate);
  }
});

test("without a public declaration internal repositories are refused, including sibling repositories", () => {
  const distribution = { ...loadDistribution(), links: {} };
  for (const [file, text] of [
    ["dist/web.js", 'const ua = "OmegaBot/1.0 (+https://github.com/future-agi/omega)";\n'],
    ["chunks/hub.mjs", 'var REPO = "future-agi/omega";\n'],
    ["package.json", JSON.stringify({ homepage: "https://github.com/future-agi/omega/tree/main/packages/cli" })],
    ["CHANGELOG.md", "See git@github.com:future-agi/omega.git\n"],
    ["README.md", "Repository: future-agi/omega\n"],
    ["README.md", "Use `@future-agi/omega`; repository `future-agi/omega`.\n"],
    ["README.md", "Use `@future-agi/omega`; source https://github.com/future-agi/omega.\n"],
    ["README.md", "Examples: https://github.com/future-agi/omega-examples\n"]
  ]) assert.deepEqual(rules(file, text, distribution), ["internal-repository"], text);
});

test("only the configured public repository passes, never a prefix, sibling, or foreign host", () => {
  const distribution = loadDistribution();
  const publicUrl = distribution.links.repository;
  const slug = new URL(publicUrl).pathname.slice(1);
  for (const reference of [publicUrl, `${publicUrl}.git`, `git+${publicUrl}.git`, `${publicUrl}/tree/main`, slug, `github.com/${slug}`, `git@github.com:${slug}.git`, `ssh://git@github.com/${slug}.git`, `${publicUrl}.`]) {
    assert.deepEqual(rules("README.md", `Source: ${reference}\n`, distribution), [], reference);
  }
  for (const reference of [`${publicUrl}-private`, `${publicUrl}-private.git`, `${publicUrl}.private`, `${publicUrl}_private`, `${publicUrl}.git.private`, `https://gitlab.com/${slug}`, `https://github.com.evil.example/${slug}`, `https://example.test/nested/${slug}`]) {
    assert.deepEqual(rules("README.md", `Source: ${reference}\n`, distribution), ["internal-repository"], reference);
  }
  const alternate = { ...distribution, links: { ...distribution.links, repository: `${publicUrl}-public` } };
  assert.deepEqual(rules("README.md", `Source: ${alternate.links.repository}\n`, alternate), []);
  assert.deepEqual(rules("README.md", `Source: ${publicUrl}\n`, alternate), ["internal-repository"]);
  assert.deepEqual(rules("README.md", "Use `@future-agi/omega` or `@future-agi/omega-core`.\n", distribution), []);
});

test("a published GHCR image passes, an unpublished sibling image does not", () => {
  const distribution = loadDistribution();
  assert.deepEqual(rules("dist/types.js", 'export const DEFAULT_CONTAINER_IMAGE = "ghcr.io/future-agi/omega-sandbox:latest";\n', distribution), []);
  for (const image of ["ghcr.io/future-agi/omega-sandbox-private:latest", "ghcr.io/future-agi/omega-ee:latest", "example.test/future-agi/omega-sandbox:latest", "xghcr.io/future-agi/omega-sandbox:latest"]) {
    assert.deepEqual(rules("dist/types.js", `const IMAGE = "${image}";\n`, distribution), ["internal-repository"], image);
  }
});

test("an owed instance passes only in its own package, file and rule, and only as often as it says", async () => {
  const owed = [{ package: "@omega/cli", file: "^chunks/hub-[A-Z0-9]+\\.mjs$", rule: "unmapped-held-mention", text: "and @omega/* packages", count: 2, owner: "test", why: "test" }];
  const two = 'a("x and @omega/* packages"); b(`y and @omega/* packages`);\n';
  await withStage({ "chunks/hub-AB12.mjs": two }, async (dir) => {
    assert.deepEqual(await lintStagedText(dir, { workspace: "@omega/cli", owed }), []);
    assert.equal((await lintStagedText(dir, { workspace: "@omega/core", owed })).length, 2, "another package's entry does not excuse this one");
  });
  await withStage({ "chunks/other.mjs": two }, async (dir) => {
    const problems = await lintStagedText(dir, { workspace: "@omega/cli", owed });
    assert.equal(problems.filter((line) => line.startsWith("chunks/other.mjs")).length, 2, "the file pattern is part of the entry");
    assert.match(problems.join("\n"), /matched 0 times, not 2; remove a fixed entry/);
  });
  await withStage({ "chunks/hub-AB12.mjs": `${two}c("z and @omega/* packages");\n` }, async (dir) => {
    assert.match((await lintStagedText(dir, { workspace: "@omega/cli", owed })).join("\n"), /matched 3 times, not 2/);
  });
});

test("what the release owes is owned by other lanes and reviewed, never by this pipeline", () => {
  assert.ok(Array.isArray(HELD_TEXT_OWED));
  for (const entry of HELD_TEXT_OWED) {
    assert.match(entry.owner, /^Hub lane: packages\/hub\/src\//, JSON.stringify(entry));
    assert.ok(entry.why.length > 0 && entry.text.length > 0 && entry.rule.length > 0);
    assert.doesNotThrow(() => new RegExp(entry.file));
  }
});

test("heldNameUses (omega init's probe) reports code-shaped uses and never a label", () => {
  assert.deepEqual(heldNameUses('{ "metadata": { "source": "@omega/core/framework" } }'), []);
  assert.deepEqual(heldNameUses('{ "dependencies": { "@omega/core": "0.0.1" } }'), ['"@omega/core": "']);
  assert.deepEqual(heldNameUses('import { tool } from "@omega/core";\nRun `npm install @omega/cli`.'), ["npm install @omega/", 'from "@omega/core']);
  assert.deepEqual(heldNameUses("from omega_agents import Agent"), ["from omega_agents"]);
});

test("a URL on a Future AGI-looking host outside the zones Future AGI holds is refused in every kind of file", () => {
  assert.deepEqual(rules("chunks/schema.mjs", 'const s = { $id: "https://omega.futureagi.dev/schemas/agent-spec.schema.json" };\n'), ["unowned-zone-url"]);
  assert.deepEqual(rules("README.md", "Docs: https://docs.future-agi.ai/omega\n"), ["unowned-zone-url"]);
  assert.deepEqual(rules("package.json", '{"homepage": "http://futureagi.dev/"}'), ["unowned-zone-url"]);
  assert.deepEqual(rules("install.sh", "curl -fsSL https://releases.futureagi.dev/install.sh | sh\n"), ["unowned-zone-url"]);
  for (const owned of ["https://docs.futureagi.com/schemas/agent-spec.schema.json", "https://futureagi.com", "https://releases.futureagi.com/stable/latest.json", "https://app.futureagi.com/login"]) {
    assert.deepEqual(rules("chunks/x.mjs", `const u = ${JSON.stringify(owned)};\n`), [], owned);
  }
  assert.deepEqual(rules("chunks/x.mjs", 'const u = "https://github.com/future-agi/sdk";\n'), [], "a host that does not name Future AGI is not this rule's");
});

// PUBLIC_REPOSITORY_REGRESSION_START
for (const scenario of ["declared public", "different internal", "no declaration"]) {
  test(`staged repository metadata: ${scenario}`, async () => {
    const source = loadDistribution();
    const distribution = { ...source, links: { ...source.links, repository: "https://github.com/future-agi/omega" } };
    const fields = linkFields(distribution, "/repo/packages/core", "/repo");
    if (scenario === "different internal") fields.repository.url = "git+https://github.com/future-agi/omega-private.git";
    if (scenario === "no declaration") {
      delete distribution.links.repository;
      delete fields.bugs;
    }
    const text = JSON.stringify({ name: "@future-agi/omega-core", ...fields });
    await withStage({ "package.json": text }, async (dir) => {
      const problems = await lintStagedText(dir, { workspace: "@omega/core", distribution, owed: [] });
      if (scenario === "declared public") assert.deepEqual(problems, []);
      else assert.equal(problems.filter((problem) => problem.includes("internal-repository")).length, 1, problems.join("\n"));
    });
  });
}
// PUBLIC_REPOSITORY_REGRESSION_END

// REPOSITORY_BOUNDARY_REGRESSION_START
for (const [label, reference] of [
  ["protocol-relative foreign host", "//gitlab.com/future-agi/omega"],
  ["protocol-relative lookalike host", "//github.com.evil.example/future-agi/omega"],
  ["URL path escaping the repository", "https://github.com/future-agi/omega/../omega-private"],
  ["encoded path escaping the repository", "https://github.com/future-agi/omega/%2e%2e/omega-private"],
  ["subpath escaping the repository", "https://github.com/future-agi/omega/tree/../../omega-private"],
  ["backslash path escaping the repository", "https://github.com/future-agi/omega/..\\omega-private"],
  ["bare path escaping the repository", "future-agi/omega/../omega-private"],
  ["Git transport path escaping the repository", "git+https://github.com/future-agi/omega.git/../omega-private"],
  ["SCP path escaping the repository", "git@github.com:future-agi/omega.git/../omega-private"],
  ["nested public slug on a foreign host", "//example.test/nested/future-agi/omega"],
  ["public slug embedded in another repository", "https://github.com/example/private/tree/main/future-agi/omega"]
]) {
  test(`public repository exception validates the complete reference: ${label}`, () => {
    const source = loadDistribution();
    const distribution = { ...source, links: { ...source.links, repository: "https://github.com/future-agi/omega" } };
    assert.deepEqual(rules("README.md", `Source: ${reference}\n`, distribution), ["internal-repository"], reference);
  });
}

test("public repository references normalize within, but never outside, the declared repository", () => {
  const source = loadDistribution();
  const distribution = { ...source, links: { ...source.links, repository: "https://github.com/future-agi/omega" } };
  const publicUrl = distribution.links.repository;
  for (const reference of [`//${new URL(publicUrl).host}${new URL(publicUrl).pathname}`, `${publicUrl}/tree/../issues`, `${publicUrl}/tree/%2e%2e/issues`, `${publicUrl}#readme`, `${publicUrl}?tab=readme-ov-file`]) {
    assert.deepEqual(rules("README.md", `Source: ${reference}\n`, distribution), [], reference);
    assert.deepEqual(rules("README.md", `Source: ${reference}\n`, { ...distribution, links: {} }), ["internal-repository"], reference);
  }
  assert.deepEqual(rules("README.md", `${publicUrl} and ${publicUrl}-private`, distribution), ["internal-repository"]);
});
// REPOSITORY_BOUNDARY_REGRESSION_END

test("Markdown delimiters never split a URL into an exempt public slug", () => {
  const distribution = loadDistribution();
  for (const reference of ["https://example.test/(future-agi/omega)", "//example.test/[future-agi/omega]", "https://github.com/future-agi/omega/(x/../../omega-private)"]) {
    assert.deepEqual(rules("README.md", `Source: ${reference}\n`, distribution), ["internal-repository"], reference);
  }
  for (const reference of [`[source](${distribution.links.repository})`, `(${distribution.links.repository})`, `[future-agi/omega]`]) {
    assert.deepEqual(rules("README.md", `Source: ${reference}\n`, distribution), [], reference);
  }
});

test("raw.githubusercontent.com references pass only for the configured public GitHub repository", () => {
  const distribution = { ...loadDistribution(), links: { ...loadDistribution().links, repository: "https://github.com/future-agi/omega" } };
  const rawInstall = "https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh";
  assert.deepEqual(rules("chunks/update-command.mjs", `return \`curl -fsSL ${rawInstall} | sh\`;\n`, distribution), []);
  assert.deepEqual(rules("chunks/update-command.mjs", `return \`curl -fsSL ${rawInstall} | sh\`;\n`, { ...distribution, links: {} }), ["internal-repository"]);
  assert.deepEqual(rules("chunks/update-command.mjs", `return \`curl -fsSL ${rawInstall} | sh\`;\n`, { ...distribution, links: { ...distribution.links, repository: "https://github.com/future-agi/omega-public" } }), ["internal-repository"]);
  for (const bad of [
    "https://raw.githubusercontent.com/future-agi/omega-private/main/scripts/install-remote.sh",
    "https://raw.githubusercontent.com/future-agi/omega/../omega-private/main/scripts/install-remote.sh",
    "https://raw.githubusercontent.com/future-agi/omega.git/main/scripts/install-remote.sh",
    "https://raw.githubusercontent.com.evil.example/future-agi/omega/main/scripts/install-remote.sh",
    "http://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh",
    "ssh://git@raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh"
  ]) {
    assert.deepEqual(rules("README.md", `Install: ${bad}\n`, distribution), ["internal-repository"], bad);
  }
});
