#!/usr/bin/env node
/**
 * The smallest post-build check that exercises the installed package bin on the
 * runner's native process implementation. Keep this outside a shell so the
 * same check has identical argv and environment on Windows and macOS.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = path.join(root, "packages", "cli", "dist-bundle");
const installRoot = mkdtempSync(path.join(os.tmpdir(), "omega-platform-install-"));
const home = mkdtempSync(path.join(os.tmpdir(), "omega-platform-smoke-"));
// Run npm's own entry point with this Node: Node refuses to spawn the Windows npm.cmd shim without a
// shell (EINVAL since CVE-2024-27980), and a shell would re-parse the paths below.
const npmCli = [
  path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  path.join(
    path.dirname(process.execPath),
    "..",
    "lib",
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  ),
].find((candidate) => existsSync(candidate));
const npm = (args, options) =>
  npmCli === undefined
    ? spawnSync("npm", args, options)
    : spawnSync(process.execPath, [npmCli, ...args], options);
const packageManifest = JSON.parse(readFileSync(path.join(bundle, "package.json"), "utf8"));
const installedBin = path.join(
  installRoot,
  "node_modules",
  ...packageManifest.name.split("/"),
  "omega-launch.cjs",
);
const env = {
  ...process.env,
  HOME: home,
  OMEGA_HOME: path.join(home, ".omega"),
  OMEGA_NO_UPDATE_CHECK: "1",
  OMEGA_OFFLINE: "1",
  NO_COLOR: "1",
};
for (const key of [
  "OMEGA_MODEL_BASE_URL",
  "OMEGA_MODEL_API_KEY",
  "OMEGA_VERTEX_CREDS",
  "OMEGA_VERTEX_SA",
  "GOOGLE_APPLICATION_CREDENTIALS",
]) {
  delete env[key];
}

function run(args) {
  const result = spawnSync(process.execPath, [installedBin, ...args], {
    cwd: home,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      [
        `platform smoke failed: omega ${args.join(" ")}`,
        result.error?.message,
        `exit=${result.status}`,
        result.stdout,
        result.stderr,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return result.stdout;
}

try {
  const pack = npm(["pack", "--silent", "--pack-destination", installRoot], {
    cwd: bundle,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (pack.error || pack.status !== 0)
    throw new Error(`npm pack failed: ${pack.stderr || pack.error?.message || pack.status}`);
  const tarball = path.join(installRoot, pack.stdout.trim().split(/\r?\n/u).at(-1));
  const install = npm(
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", installRoot, tarball],
    {
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  if (install.error || install.status !== 0)
    throw new Error(
      `npm install failed: ${install.stderr || install.error?.message || install.status}`,
    );

  const version = run(["--version"]).trim();
  if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(version)) {
    throw new Error(`platform smoke returned an invalid version: ${JSON.stringify(version)}`);
  }

  const reply = run(["chat", "--backend", "echo", "--no-tui", "-p", "platform smoke"]);
  if (!reply.includes("Echo: platform smoke")) {
    throw new Error(`platform smoke returned no echo reply: ${JSON.stringify(reply)}`);
  }

  process.stdout.write(`platform smoke passed: omega ${version}\n`);
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(installRoot, { recursive: true, force: true });
}
