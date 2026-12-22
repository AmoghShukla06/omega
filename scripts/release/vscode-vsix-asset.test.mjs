// The GitHub release must attach an installable VS Code / Cursor extension (`.vsix`), not a tarball that
// `code --install-extension` cannot load, and the docs must say how to install it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const workflow = read(".github/workflows/publish.yml");
const manifest = JSON.parse(read("integrations/vscode/package.json"));

test("vscode release asset: the GitHub release packages a .vsix and lists it in SHA256SUMS", () => {
  assert.ok(workflow.includes('package --no-dependencies --out "$OUT/omega-vscode-${VERSION}.vsix"'));
  assert.equal(
    (workflow.match(/--extra-checksum "\$OUT\/omega-vscode-\$\{VERSION\}\.vsix"/g) ?? []).length,
    2,
    "both unsigned and signed provenance steps include the .vsix in SHA256SUMS.txt",
  );
  assert.equal(
    (workflow.match(/--extra-checksum "\$OUT\/omega\.rb"/g) ?? []).length,
    2,
    "both unsigned and signed provenance steps include omega.rb in SHA256SUMS.txt",
  );
  assert.ok(workflow.includes("sha256sum -c SHA256SUMS.txt"));
  assert.ok(!/omega-vscode-[^\s"]*\.tar\.gz/.test(workflow), "no omega-vscode tarball is built or listed");
  assert.equal((workflow.match(/cp LICENSE integrations\/vscode\/LICENSE/g) ?? []).length, 2, "both package steps add the LICENSE");
});

test("vscode release asset: the manifest packs only the bundle, README and LICENSE", () => {
  assert.deepEqual(manifest.files, ["dist/extension.js", "dist/omega-acp.mjs", "README.md", "LICENSE"]);
  assert.equal(manifest.main, "./dist/extension.js");
  assert.equal(manifest.publisher, "future-agi");
  assert.equal(manifest.private, true, "neither marketplace reads it, and it keeps the extension off npm");
  assert.equal(manifest.repository?.url, "https://github.com/future-agi/omega.git");
});

test("vscode release asset: both release jobs smoke the packaged .vsix before it goes anywhere", () => {
  const smokes = [...workflow.matchAll(/node scripts\/release\/vscode-extension-smoke\.mjs --vsix/g)];
  assert.equal(smokes.length, 2);
  assert.ok(smokes[1].index < workflow.indexOf("@vscode/vsce@3.2.2 publish"));
  assert.match(workflow, /@vscode\/vsce@3\.2\.2 publish .* --skip-duplicate\n/, "a rerun still reaches Open VSX");
});

// Runs the workflow's own Open VSX script with a stand-in `npx` that prints its arguments.
function runOpenVsxStep(env) {
  const step = workflow.split("- name: Publish the same .vsix to Open VSX\n")[1].split("\n\n")[0];
  assert.ok(step.includes("if: vars.OVSX_PUBLISH_ENABLED == 'true'"), "the owner's switch guards the step");
  assert.ok(step.includes("OVSX_PAT: ${{ secrets.OVSX_PAT }}"), "the token is set on this step");
  const bin = mkdtempSync(join(tmpdir(), "omega-ovsx-step-"));
  try {
    writeFileSync(join(bin, "npx"), '#!/bin/sh\necho "npx $*"\n');
    chmodSync(join(bin, "npx"), 0o755);
    const { OVSX_PAT: _ambient, ...base } = process.env;
    return spawnSync("bash", ["-c", step.split("run: |\n")[1]], {
      encoding: "utf8",
      env: { ...base, PATH: `${bin}${delimiter}${base.PATH}`, RUNNER_TEMP: "/runner", ...env },
    });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test("vscode release asset: without OVSX_PAT the Open VSX step skips and the job still passes", () => {
  for (const env of [{}, { OVSX_PAT: "" }]) {
    const result = runOpenVsxStep(env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^::notice::OVSX_PAT is not set/);
    assert.ok(!result.stdout.includes("npx"), "nothing is published");
  }
});

test("vscode release asset: with OVSX_PAT the same .vsix goes to Open VSX and the token stays off the command line", () => {
  const result = runOpenVsxStep({ OVSX_PAT: "placeholder" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "npx --yes ovsx@0.10.2 publish /runner/omega-vscode.vsix --skip-duplicate\n");
  assert.equal((workflow.match(/secrets\.OVSX_PAT/g) ?? []).length, 1, "only the Open VSX step gets the token");
});

test("vscode release asset: the docs give the install steps and are linked", () => {
  const page = read("docs/public-docs/get-started/editor-extension.md");
  assert.ok(page.includes("`code --install-extension omega-vscode-<version>.vsix`"));
  assert.ok(page.includes("`cursor --install-extension omega-vscode-<version>.vsix`"));
  assert.ok(page.includes("not on the VS Code Marketplace or Open VSX yet"));
  assert.ok(read("docs/public-docs/get-started/coding-agents.md").includes("(editor-extension.md)"));
  assert.ok(read("integrations/vscode/README.md").includes("get-started/editor-extension.md"));
});
