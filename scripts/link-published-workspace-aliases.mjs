#!/usr/bin/env node
/**
 * Link published `@future-agi/omega*` package names into the checkout's `node_modules/@future-agi/`
 * so plain `node` and `node --import tsx` resolve both `@future-agi/omega*` and `@omega/*` inside
 * a built checkout without requiring the offline docs preload.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function publishedWorkspaceAliasMap(repoRoot = DEFAULT_REPO) {
  const distPath = path.join(repoRoot, "release", "distribution.json");
  if (!existsSync(distPath)) return [];
  const dist = JSON.parse(readFileSync(distPath, "utf8"));
  const base = typeof dist?.names?.npm === "string" ? dist.names.npm : "@future-agi/omega";
  const scopePrefix = base.includes("/") ? base.slice(0, base.indexOf("/")) : "";
  const cliPkgName = base.includes("/") ? base.slice(base.indexOf("/") + 1) : base;
  const workspaceNames = [
    ...(typeof dist?.ship?.cli === "string" ? [dist.ship.cli] : []),
    ...(Array.isArray(dist?.ship?.libraries) ? dist.ship.libraries : []),
  ];
  const entries = [];
  for (const workspaceName of workspaceNames) {
    if (typeof workspaceName !== "string" || !workspaceName.startsWith("@omega/")) continue;
    const short = workspaceName.slice("@omega/".length);
    const packageDir = path.join(repoRoot, "packages", short);
    if (!existsSync(path.join(packageDir, "package.json"))) continue;
    const publishedShort =
      workspaceName === dist?.ship?.cli ? cliPkgName : `${cliPkgName}-${short}`;
    const publishedName = scopePrefix ? `${scopePrefix}/${publishedShort}` : publishedShort;
    entries.push({
      workspaceName,
      publishedName,
      scopeDir: scopePrefix,
      linkName: publishedShort,
      packageDir,
    });
  }
  return entries;
}

export function linkPublishedWorkspaceAliases(repoRoot = DEFAULT_REPO, { onlyPackageDir } = {}) {
  const nodeModulesDir = path.join(repoRoot, "node_modules");
  if (!existsSync(nodeModulesDir)) return [];
  const resolvedFilter = onlyPackageDir ? path.resolve(onlyPackageDir) : undefined;
  const linked = [];
  for (const entry of publishedWorkspaceAliasMap(repoRoot)) {
    if (resolvedFilter !== undefined && path.resolve(entry.packageDir) !== resolvedFilter) continue;
    const parentDir = entry.scopeDir ? path.join(nodeModulesDir, entry.scopeDir) : nodeModulesDir;
    mkdirSync(parentDir, { recursive: true });
    const linkPath = path.join(parentDir, entry.linkName);
    const relativeTarget = path.relative(parentDir, entry.packageDir);
    let alreadyLinked = false;
    try {
      const stat = lstatSync(linkPath);
      if (stat.isSymbolicLink()) {
        const current = readlinkSync(linkPath);
        if (path.resolve(parentDir, current) === path.resolve(entry.packageDir)) {
          alreadyLinked = true;
        } else {
          rmSync(linkPath, { force: true });
        }
      } else {
        rmSync(linkPath, { recursive: true, force: true });
      }
    } catch {
      // link does not exist yet
    }
    if (!alreadyLinked) {
      symlinkSync(relativeTarget, linkPath, process.platform === "win32" ? "junction" : "dir");
    }
    linked.push(entry.publishedName);
  }
  return linked;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const linked = linkPublishedWorkspaceAliases();
  if (process.argv.includes("--verbose")) {
    process.stdout.write(
      `Linked ${linked.length} published workspace alias(es) into node_modules/@future-agi\n`,
    );
  }
}
