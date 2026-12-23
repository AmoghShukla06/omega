// help/get-help asks for `omega doctor --json` in a bug report. This runs it on a fresh HOME and
// checks the shape the page describes: a protocol id, a summary and one entry per check, no secrets.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../../..");
const CLI = join(REPO, "packages/cli/dist/index.js");

function omega(cwd: string, ...args: string[]) {
  // A fresh HOME, and no OMEGA_HOME or OMEGA_PROFILE from the caller, so the report reads no real store.
  const { OMEGA_HOME: _home, OMEGA_PROFILE: _profile, ...env } = process.env;
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }
  });
  return { code: run.status, out: run.stdout };
}

test("omega doctor --json reports each check with what it expected and what it measured", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-hl3-doctor-"));
  try {
    const run = omega(dir, "doctor", "--json");
    assert.equal(run.code, 0, "no check fails on a fresh setup");
    const report = JSON.parse(run.out);
    assert.equal(report.protocol, "omega-doctor-report/v1");
    assert.equal(report.ok, true);
    assert.deepEqual(Object.keys(report.summary).sort(), ["fail", "ok", "warn"]);
    const ids = report.checks.map((check: { id: string }) => check.id);
    for (const id of ["node", "credentials", "chat-backend", "mcp-config", "user-config"]) {
      assert.ok(ids.includes(id), `the report has the ${id} check`);
    }
    for (const check of report.checks) {
      assert.deepEqual(
        ["expected", "group", "id", "label", "measured", "status"].every((key) => key in check),
        true
      );
    }
    const credentials = report.checks.find((check: { id: string }) => check.id === "credentials");
    assert.equal(credentials.status, "warn");
    assert.equal(credentials.fixCommand, "omega login");
    assert.deepEqual(readdirSync(dir), [], "doctor wrote nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omega --version prints the package version, which does not identify a commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-hl3-version-"));
  try {
    const run = omega(dir, "--version");
    assert.equal(run.code, 0);
    assert.equal(run.out.trim(), "1.9.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
