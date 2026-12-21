import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const INSTALLER = path.join(REPO_ROOT, "scripts", "install.ps1");
const INSTALLATION_DOC = path.join(
  REPO_ROOT,
  "docs",
  "public-docs",
  "get-started",
  "installation.md",
);

const readSources = async () =>
  Promise.all([readFile(INSTALLER, "utf8"), readFile(INSTALLATION_DOC, "utf8")]);

test("the Windows installer is a safe, version-pinned npm entry point", async () => {
  const [installer] = await readSources();
  assert.match(installer, /^\[CmdletBinding\(\)\]/);
  assert.match(installer, /Set-StrictMode -Version Latest/);
  assert.match(installer, /Find-Executable @\("npm\.cmd", "npm"\)/);
  assert.match(installer, /Find-Executable @\("node\.exe", "node"\)/);
  assert.match(installer, /& \$Npm\.Source @Arguments/);
  assert.match(installer, /@future-agi\/omega/);
  assert.doesNotMatch(
    installer,
    /Invoke-Expression|\biex\b/i,
    "the installer must not execute downloaded text",
  );

  const versionPattern = installer.match(/\[ValidatePattern\('([^']+)'\)\]/)?.[1];
  assert.ok(versionPattern, "the installer must validate the package version before invoking npm");
  const version = new RegExp(versionPattern);
  assert.equal(version.test("latest"), true);
  assert.equal(version.test("1.8.2"), true);
  assert.equal(version.test("1.8.2-beta.1"), true);
  assert.equal(version.test("1.8.2; Remove-Item -Recurse C:\\"), false);
});

test("the installation guide exposes the PowerShell path and its lifecycle commands", async () => {
  const [, docs] = await readSources();
  assert.match(docs, /scripts\/install\.ps1/);
  assert.match(
    docs,
    /Invoke-WebRequest https:\/\/raw\.githubusercontent\.com\/future-agi\/omega\/main\/scripts\/install\.ps1/,
  );
  // Client Windows defaults to the Restricted execution policy, so `& $installer` would refuse to run.
  assert.match(docs, /powershell -NoProfile -ExecutionPolicy Bypass -File \$installer\n/);
  assert.match(docs, /-ExecutionPolicy Bypass -File \$installer -Version 1\.8\.2/);
  assert.match(docs, /-ExecutionPolicy Bypass -File \$installer -Uninstall/);
  assert.doesNotMatch(docs, /& \$installer/);
  assert.match(docs, /Remove-Item \$installer/);
  assert.match(docs, /-Version 1\.8\.2/);
  assert.match(docs, /-Uninstall/);
});
