import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveWorkspaceRoot } from "./workspace-root.js";

const fixtures: string[] = [];

describe("resolveWorkspaceRoot", () => {
  afterEach(() => {
    for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
  });

  it("uses and canonicalizes the git root for an implicit launch", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "omega-workspace-root-"));
    fixtures.push(fixture);
    const repo = path.join(fixture, "repo");
    const nested = path.join(repo, "packages", "web");
    mkdirSync(nested, { recursive: true });

    expect(resolveWorkspaceRoot(nested, undefined, {
      resolveGitRoot: () => repo,
    })).toBe(realpathSync.native(repo));
  });

  it("reuses the nearest existing .omega store outside a repository", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "omega-workspace-root-"));
    fixtures.push(fixture);
    const savedRoot = path.join(fixture, "saved");
    const nested = path.join(savedRoot, "packages", "web");
    mkdirSync(path.join(savedRoot, ".omega"), { recursive: true });
    mkdirSync(nested, { recursive: true });

    expect(resolveWorkspaceRoot(nested, undefined, {
      resolveGitRoot: () => undefined,
    })).toBe(realpathSync.native(savedRoot));
  });

  it("keeps an explicit workspace authoritative while collapsing symlinked paths", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "omega-workspace-root-"));
    fixtures.push(fixture);
    const target = path.join(fixture, "target");
    const link = path.join(fixture, "link");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, link, "dir");

    expect(resolveWorkspaceRoot(path.join(fixture, "other"), link, {
      resolveGitRoot: () => { throw new Error("explicit workspace must skip discovery"); },
    })).toBe(realpathSync.native(target));
  });
});
