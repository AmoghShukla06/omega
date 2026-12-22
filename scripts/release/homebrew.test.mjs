import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildBottleTarball, renderOmegaFormula } from "./homebrew.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

async function withTemp(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-homebrew-test-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("buildBottleTarball packages a portable Homebrew :all bottle with Cellar layout, receipt, and symlink-safe bin wrapper", async () => {
  await withTemp(async (dir) => {
    const pkgSrc = path.join(dir, "src", "package");
    await mkdir(pkgSrc, { recursive: true });
    await writeFile(
      path.join(pkgSrc, "package.json"),
      JSON.stringify({ name: "@future-agi/omega", version: "1.2.3", type: "module" }),
      "utf8",
    );
    await writeFile(
      path.join(pkgSrc, "omega-launch.cjs"),
      'process.stdout.write("omega-bottle-ok:" + (process.env.OMEGA_BOTTLE_TEST_NODE ?? "path-node") + ":" + process.argv.slice(2).join(",") + "\\n");\n',
      "utf8",
    );
    const cliTarball = path.join(dir, "omega-cli-1.2.3.tar.gz");
    execFileSync("tar", ["-czf", cliTarball, "-C", path.join(dir, "src"), "package"]);
    const cliSha256 = createHash("sha256").update(readFileSync(cliTarball)).digest("hex");

    const outDir = path.join(dir, "out");
    const built = await buildBottleTarball({ version: "1.2.3", cliTarball, cliSha256, outDir });
    assert.equal(built.bottleFileName, "omega-1.2.3.all.bottle.tar.gz");
    assert.match(built.bottleSha256, /^[0-9a-f]{64}$/);

    const entries = execFileSync("tar", ["-tzf", built.bottlePath], { encoding: "utf8" })
      .trim()
      .split("\n");
    assert.ok(entries.includes("omega/1.2.3/bin/omega"), entries.join("\n"));
    assert.ok(entries.includes("omega/1.2.3/INSTALL_RECEIPT.json"), entries.join("\n"));
    assert.ok(entries.includes("omega/1.2.3/.brew/omega.rb"), entries.join("\n"));
    assert.ok(entries.includes("omega/1.2.3/libexec/package/omega-launch.cjs"), entries.join("\n"));

    // Simulate pouring the bottle into a Homebrew Cellar with opt/node symlink and executing via PREFIX/bin/omega.
    const prefix = path.join(dir, "homebrew");
    const cellar = path.join(prefix, "Cellar");
    const optNodeBin = path.join(prefix, "opt", "node", "bin");
    const prefixBin = path.join(prefix, "bin");
    await mkdir(cellar, { recursive: true });
    await mkdir(optNodeBin, { recursive: true });
    await mkdir(prefixBin, { recursive: true });
    // A wrapper (not a bare symlink) so the test proves the launcher used PREFIX/opt/node, not a node on PATH.
    await writeFile(
      path.join(optNodeBin, "node"),
      `#!/bin/sh\nOMEGA_BOTTLE_TEST_NODE=opt exec ${JSON.stringify(process.execPath)} "$@"\n`,
      "utf8",
    );
    await chmod(path.join(optNodeBin, "node"), 0o755);
    execFileSync("tar", ["-xzf", built.bottlePath, "-C", cellar]);

    const pouredKeg = path.join(cellar, "omega", "1.2.3");
    const receipt = JSON.parse(
      await readFile(path.join(pouredKeg, "INSTALL_RECEIPT.json"), "utf8"),
    );
    assert.equal(receipt.built_as_bottle, true);
    assert.equal(receipt.source.versions.stable, "1.2.3");

    const linkedBin = path.join(prefixBin, "omega");
    await symlink(path.join("..", "Cellar", "omega", "1.2.3", "bin", "omega"), linkedBin);
    const out = execFileSync(linkedBin, ["--version", "check"], {
      env: { PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.equal(out.trim(), "omega-bottle-ok:opt:--version,check");
    const envOut = execFileSync(linkedBin, ["deploy", "--env-file", "/nonexistent.omega-homebrew-test.env"], {
      env: { PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.equal(envOut.trim(), "omega-bottle-ok:opt:deploy,--env-file,/nonexistent.omega-homebrew-test.env");
  });
});

test("renderOmegaFormula stamps url, cli sha256, bottle block, and Formula[node] install stanza", () => {
  const cliSha256 = "a".repeat(64);
  const bottleSha256 = "b".repeat(64);
  const formula = renderOmegaFormula({ version: "1.2.3", cliSha256, bottleSha256 });
  assert.ok(
    formula.includes(
      'url "https://github.com/future-agi/omega/releases/download/v1.2.3/omega-cli-1.2.3.tar.gz"',
    ),
  );
  assert.ok(formula.includes(`sha256 "${cliSha256}"`));
  assert.ok(
    formula.includes('root_url "https://github.com/future-agi/omega/releases/download/v1.2.3"'),
  );
  assert.ok(formula.includes(`sha256 cellar: :any_skip_relocation, all: "${bottleSha256}"`));
  assert.ok(formula.includes('Formula["node"].opt_bin/"node"'));
});

test("packaging/homebrew/omega.rb and publish.yml carry bottle metadata without direct tap push", () => {
  const template = readFileSync(path.join(root, "packaging/homebrew/omega.rb"), "utf8");
  const publishYml = readFileSync(path.join(root, ".github/workflows/publish.yml"), "utf8");
  assert.match(template, /bottle do/);
  assert.match(template, /sha256 cellar: :any_skip_relocation, all: "REPLACE_WITH_BOTTLE_SHA256"/);
  assert.ok(publishYml.includes("scripts/release/homebrew.mjs --build-bottle"));
  assert.ok(!publishYml.includes("--push-tap"));
  assert.ok(!publishYml.includes("HOMEBREW_TAP_TOKEN"));
  assert.equal(
    (publishYml.match(/--extra-checksum "\$OUT\/omega-\$\{VERSION\}\.all\.bottle\.tar\.gz"/g) ?? []).length,
    2,
    "both unsigned and signed provenance steps include the Homebrew bottle in SHA256SUMS.txt",
  );
  assert.ok(publishYml.includes("sha256sum -c SHA256SUMS.txt"));
});

test("publish.yml lists archive contents to RUNNER_TEMP before grep -Fq to avoid pipefail SIGPIPE", () => {
  const publishYml = readFileSync(path.join(root, ".github/workflows/publish.yml"), "utf8");
  assert.doesNotMatch(
    publishYml,
    /\b(?:tar|unzip)\b[^\n]*\|\s*grep\s+-[^\n]*q/,
    "piping tar or unzip into grep -q under set -o pipefail triggers SIGPIPE when grep exits early",
  );
  assert.ok(
    publishYml.includes(
      'unzip -l "$OUT/omega-vscode-${VERSION}.vsix" > "$RUNNER_TEMP/vsix-list.txt"',
    ),
  );
  assert.ok(
    publishYml.includes("grep -Fq 'extension/dist/omega-acp.mjs' \"$RUNNER_TEMP/vsix-list.txt\""),
  );
  assert.ok(
    publishYml.includes(
      'tar -tzf "$OUT/omega-${VERSION}.all.bottle.tar.gz" > "$RUNNER_TEMP/bottle-list.txt"',
    ),
  );
  assert.ok(
    publishYml.includes('grep -Fq "omega/${VERSION}/bin/omega" "$RUNNER_TEMP/bottle-list.txt"'),
  );
  assert.ok(
    publishYml.includes(
      'grep -Fq "omega/${VERSION}/INSTALL_RECEIPT.json" "$RUNNER_TEMP/bottle-list.txt"',
    ),
  );
});
