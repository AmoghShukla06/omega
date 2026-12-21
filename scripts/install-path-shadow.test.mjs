// install.sh must say when an earlier PATH entry (usually the npm
// package) still runs instead of the source install, and how to switch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const installer = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "install.sh"), "utf8");

function slice(startMarker, endMarker) {
  const start = installer.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${startMarker}`);
  const end = installer.indexOf(endMarker, start);
  assert.ok(end > start, `missing ${endMarker}`);
  return installer.slice(start, end);
}

const helpers = slice("warn() {", "\n") + "\n" + slice("is_npm_omega() {", "\nNPM_SWITCH_HINT=") + "\n"
  + slice("NPM_SWITCH_HINT=", "\n") + "\n";
const shadowBlock = slice("hash -r 2>/dev/null || true", "\necho\nok \"Done. Next:\"");

function fakeOmega(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "#!/bin/sh\necho omega\n");
  chmodSync(file, 0o755);
}

function run(pathDirs, commandLink) {
  const script = `set -euo pipefail\n${helpers}\nCOMMAND_LINK=${JSON.stringify(commandLink)}\nTARGET_DIR=${JSON.stringify(path.dirname(commandLink))}\n${shadowBlock}\n`;
  return execFileSync("bash", ["-c", script], {
    env: { PATH: [...pathDirs, "/usr/bin", "/bin"].join(":") },
    encoding: "utf8"
  });
}

test("warns with npm switch steps when the npm omega shadows the source install", () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-shadow-"));
  try {
    const npmBin = path.join(root, ".npm-global", "bin");
    fakeOmega(path.join(root, ".npm-global", "lib", "node_modules", "@future-agi", "omega", "dist", "bin.js"));
    mkdirSync(npmBin, { recursive: true });
    symlinkSync(path.join(root, ".npm-global", "lib", "node_modules", "@future-agi", "omega", "dist", "bin.js"), path.join(npmBin, "omega"));
    const localBin = path.join(root, ".local", "bin");
    fakeOmega(path.join(localBin, "omega"));

    const out = run([npmBin, localBin], path.join(localBin, "omega"));
    assert.match(out, /Another omega comes earlier on your PATH/);
    assert.ok(out.includes(path.join(npmBin, "omega")));
    assert.match(out, /npm uninstall -g @future-agi\/omega/);
    assert.ok(out.includes(`Until then, run this install as: ${path.join(localBin, "omega")}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("names the earlier PATH entry when a non-npm omega shadows the install", () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-shadow-"));
  try {
    const otherBin = path.join(root, "other", "bin");
    fakeOmega(path.join(otherBin, "omega"));
    const localBin = path.join(root, ".local", "bin");
    fakeOmega(path.join(localBin, "omega"));
    const out = run([otherBin, localBin], path.join(localBin, "omega"));
    assert.ok(out.includes(`put ${localBin} before ${otherBin} on PATH`));
    assert.doesNotMatch(out, /npm uninstall/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stays quiet when the new install is the omega that runs", () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-shadow-"));
  try {
    const localBin = path.join(root, ".local", "bin");
    fakeOmega(path.join(localBin, "omega"));
    assert.equal(run([localBin], path.join(localBin, "omega")), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the refusal for an npm-owned command link says how to switch", () => {
  assert.match(
    installer,
    /if is_npm_omega "\$\{COMMAND_LINK\}"; then\n\s+die "Refusing to manage artifact: \$\{COMMAND_LINK\} belongs to the npm package @future-agi\/omega\. \$\{NPM_SWITCH_HINT\}"/
  );
});
