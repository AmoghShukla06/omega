// bundle-rollback.ts on install.sh's layout in temp dirs (no network). The end-to-end runs through
// `omega update --yes` and `omega update rollback`, and the swap helper's keep rules, are in update-rollback.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { previousInstallDir, readInstallIdentity, renderBundleRollback, rollbackBundleInstall } from "./bundle-rollback.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A bundle directory: the files the swap and rollback gate on, and a launcher that prints its version. */
function writeBundle(dir: string, version: string, manifest: Record<string, unknown> = {}): void {
  mkdirSync(path.join(dir, "chunks"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "@omega/cli", version, bin: { omega: "./omega-launch.cjs" }, ...manifest })}\n`);
  writeFileSync(path.join(dir, "omega-launch.cjs"), "process.stdout.write(require('./package.json').version + '\\n');\n");
  chmodSync(path.join(dir, "omega-launch.cjs"), 0o755);
  writeFileSync(path.join(dir, "omega.mjs"), "export {};\n");
  writeFileSync(path.join(dir, "chunks", `build-${version}.mjs`), "export {};\n");
}

function versionOf(dir: string): string | undefined {
  return readInstallIdentity(dir)?.version;
}

/** install.sh's layout at `version` (receipt beside node_modules/@omega/cli) and, when `kept` is given, a kept copy beside it. */
function installWithKept(version: string, kept?: string, opts: { readonly receipt?: boolean } = {}): { root: string; live: string; keptDir: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-bundle-rollback-")));
  roots.push(root);
  const live = path.join(root, "node_modules", "@omega", "cli");
  writeBundle(live, version);
  if (opts.receipt !== false) {
    writeFileSync(
      path.join(root, ".omega-install-owner"),
      `omega-cli-install-owner-v1\nid=1.2.3\ninstall=${root}\ncommand=/home/u/.local/bin/omega\ntarget=${root}/node_modules/.bin/omega\n`
    );
  }
  const keptDir = previousInstallDir(live);
  if (kept !== undefined) writeBundle(keptDir, kept);
  return { root, live, keptDir };
}

const reports = (dir: string) => versionOf(dir);

describe("rollbackBundleInstall swaps the kept install back (in process)", () => {
  it("keeps the previous install beside the live one, as a hidden sibling", () => {
    expect(previousInstallDir("/opt/omega/node_modules/@omega/cli")).toBe("/opt/omega/node_modules/@omega/.cli.previous");
    expect(previousInstallDir("/home/u/.local/share/omega/node_modules/@omega/cli/")).toBe("/home/u/.local/share/omega/node_modules/@omega/.cli.previous");
  });

  it("swaps the two directories and keeps the replaced release where the old one was", () => {
    const { root, live, keptDir } = installWithKept("0.2.0", "0.1.0");
    const outcome = rollbackBundleInstall(live, { reportedVersion: reports });
    expect(outcome).toEqual({ kind: "rolled-back", installDir: live, installRoot: root, keptDir, fromVersion: "0.2.0", toVersion: "0.1.0", replacedAt: keptDir });
    expect(versionOf(live)).toBe("0.1.0");
    expect(existsSync(path.join(live, "chunks", "build-0.1.0.mjs"))).toBe(true);
    expect(versionOf(keptDir)).toBe("0.2.0");
    expect(readdirSync(path.dirname(live)).sort()).toEqual([".cli.previous", "cli"]);
    const [text, code] = renderBundleRollback(outcome);
    expect(code).toBe(0);
    expect(text).toContain(`rolled back omega 0.2.0 → 0.1.0 in ${root}.`);
    expect(text).toContain(`omega 0.2.0 is kept at ${keptDir}`);
  });

  it("with nothing kept, says so, exit 1, followed by the command's hint on installing a version", () => {
    const { live, keptDir } = installWithKept("0.2.0");
    const outcome = rollbackBundleInstall(live, { reportedVersion: reports });
    expect(outcome).toEqual({ kind: "nothing-kept", installDir: live, keptDir });
    const [text, code] = renderBundleRollback(outcome, "  HINT\n");
    expect(code).toBe(1);
    expect(text).toContain(`no previous install is kept at ${keptDir}`);
    expect(text).toContain("`omega update --yes` keeps the version it replaces there");
    expect(text.endsWith("  HINT\n")).toBe(true);
    expect(versionOf(live)).toBe("0.2.0");
  });

  it("refuses a kept copy of the version already installed, changing nothing, with the hint on installing a version", () => {
    const { live, keptDir } = installWithKept("0.2.0", "0.2.0");
    const outcome = rollbackBundleInstall(live, { reportedVersion: reports });
    expect(outcome).toMatchObject({ kind: "refused", sameVersion: true });
    const [text, code] = renderBundleRollback(outcome, "  HINT\n");
    expect(code).toBe(1);
    expect(text).toContain(`the copy kept at ${keptDir} is omega 0.2.0 too, the version already installed, so there is no earlier version to put back. Nothing was changed.`);
    expect(text.endsWith("  HINT\n")).toBe(true);
    expect(text).not.toContain("rolled back");
    expect(readdirSync(path.dirname(live)).sort()).toEqual([".cli.previous", "cli"]);
  });

  it("for a copy install.sh does not own (no receipt), says `omega update --yes` does not replace it, without the install.sh hint", () => {
    const { root, live } = installWithKept("0.2.0", undefined, { receipt: false });
    const outcome = rollbackBundleInstall(live, { reportedVersion: reports });
    expect(outcome).toMatchObject({ kind: "nothing-kept", notSelfUpdating: `there is no install.sh receipt at ${path.join(root, ".omega-install-owner")}` });
    const [text, code] = renderBundleRollback(outcome, "  HINT\n");
    expect(code).toBe(1);
    expect(text).toContain("so `omega update --yes` does not replace this copy or keep one of it.");
    expect(text).toContain("Install the version you want the way this copy was installed.");
    expect(text).not.toContain("HINT");
    expect(text).not.toContain("keeps the version it replaces there");
  });

  it("refuses a kept copy beside a copy install.sh does not own, changing nothing", () => {
    const { live, keptDir } = installWithKept("0.2.0", "0.1.0", { receipt: false });
    const outcome = rollbackBundleInstall(live, { reportedVersion: reports });
    expect(outcome.kind).toBe("refused");
    expect(renderBundleRollback(outcome)[0]).toContain("not replacing these files: there is no install.sh receipt");
    expect(versionOf(live)).toBe("0.2.0");
    expect(versionOf(keptDir)).toBe("0.1.0");
  });

  it("refuses a kept copy that is not a directory, incomplete, another package, the registry package, or whose build fails or reports another version, and a live dir that is no install, changing nothing", () => {
    const cases: readonly [string, (keptDir: string, live: string) => void, (dir: string) => string | undefined, string][] = [
      ["kept path is a file", (keptDir) => { rmSync(keptDir, { recursive: true }); writeFileSync(keptDir, "not a directory\n"); }, reports, "is not a directory, so it is not a kept install"],
      ["no omega.mjs", (keptDir) => rmSync(path.join(keptDir, "omega.mjs")), reports, "is not a complete Omega install"],
      ["another package", (keptDir) => writeBundle(keptDir, "0.1.0", { name: "left-pad" }), reports, "holds left-pad, not @omega/cli"],
      ["the registry package", (keptDir) => writeBundle(keptDir, "0.1.0", { omegaRelease: { schemaVersion: 1 } }), reports, "is the package npm installs from a registry"],
      ["fails --version", () => undefined, () => undefined, "failed its --version check"],
      ["reports another version", () => undefined, () => "0.0.9", "reports version 0.0.9, not 0.1.0"],
      ["live dir is no install", (_keptDir, live) => rmSync(path.join(live, "omega-launch.cjs")), reports, "does not look like an Omega install (no omega-launch.cjs)"]
    ];
    for (const [label, damage, reportedVersion, reason] of cases) {
      const { live, keptDir } = installWithKept("0.2.0", "0.1.0");
      damage(keptDir, live);
      const outcome = rollbackBundleInstall(live, { reportedVersion });
      expect(outcome.kind, label).toBe("refused");
      const [text, code] = renderBundleRollback(outcome);
      expect(code, label).toBe(1);
      expect(text, label).toContain(reason);
      expect(text, label).toContain("Nothing was changed.");
      expect(versionOf(live), label).toBe("0.2.0");
    }
  });

  it("the default check runs the kept build with this Node, through the resolver, and compares what it reports", () => {
    const { live, keptDir } = installWithKept("0.2.0", "0.1.0");
    // The running install: a module of the live package, as a bundle chunk is (module-scope.ts finds its package from it).
    const anchor = pathToFileURL(path.join(live, "omega.mjs")).href;
    writeFileSync(path.join(keptDir, "omega-launch.cjs"), "process.exit(3);\n");
    expect(rollbackBundleInstall(live, { anchor })).toMatchObject({ kind: "refused", reason: expect.stringContaining("failed its --version check") });
    writeFileSync(path.join(keptDir, "omega-launch.cjs"), "process.stdout.write('9.9.9\\n');\n");
    expect(rollbackBundleInstall(live, { anchor })).toMatchObject({ kind: "refused", reason: expect.stringContaining("reports version 9.9.9, not 0.1.0") });
    writeBundle(keptDir, "0.1.0");
    expect(rollbackBundleInstall(live, { anchor }).kind).toBe("rolled-back");
    expect(versionOf(live)).toBe("0.1.0");
  });

  it("the default check never starts a kept copy that is not beside the running omega's own package", () => {
    // Without an anchor the running omega is this checkout's packages/cli, so this temp install's kept copy is not its own.
    const { live, keptDir } = installWithKept("0.2.0", "0.1.0");
    const marker = path.join(path.dirname(keptDir), "started");
    writeFileSync(path.join(keptDir, "omega-launch.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\nprocess.stdout.write("0.1.0\\n");\n`);
    const outcome = rollbackBundleInstall(live);
    expect(outcome).toMatchObject({ kind: "refused", reason: expect.stringContaining("failed its --version check") });
    expect(renderBundleRollback(outcome)[0]).toContain("Nothing was changed.");
    expect(existsSync(marker)).toBe(false);
    expect(versionOf(live)).toBe("0.2.0");
    expect(versionOf(keptDir)).toBe("0.1.0");
    // A symlink at the kept location, to a real kept copy elsewhere, is refused before anything runs.
    const other = installWithKept("0.3.0", "0.1.0");
    rmSync(keptDir, { recursive: true });
    symlinkSync(other.keptDir, keptDir);
    const linked = rollbackBundleInstall(live, { anchor: pathToFileURL(path.join(live, "omega.mjs")).href });
    expect(linked).toMatchObject({ kind: "refused", reason: expect.stringContaining("is not a directory, so it is not a kept install") });
    expect(versionOf(live)).toBe("0.2.0");
  });

  it("puts the current install back when the kept copy cannot be moved into place", () => {
    const { live, keptDir } = installWithKept("0.2.0", "0.1.0");
    const rename = (from: string, to: string): void => {
      if (from === keptDir) throw new Error("EXDEV: injected");
      renameSync(from, to);
    };
    const outcome = rollbackBundleInstall(live, { reportedVersion: reports, rename });
    expect(outcome).toMatchObject({ kind: "refused" });
    expect(renderBundleRollback(outcome)[0]).toContain("EXDEV: injected");
    expect(versionOf(live)).toBe("0.2.0");
    expect(versionOf(keptDir)).toBe("0.1.0");
    expect(readdirSync(path.dirname(live)).sort()).toEqual([".cli.previous", "cli"]);
  });

  it("refuses when the current install cannot be moved aside, and says where it is when it cannot be put back", () => {
    {
      const { live, keptDir } = installWithKept("0.2.0", "0.1.0");
      const rename = (): void => {
        throw new Error("EACCES: injected");
      };
      const outcome = rollbackBundleInstall(live, { reportedVersion: reports, rename });
      const [text, code] = renderBundleRollback(outcome);
      expect(code).toBe(1);
      expect(text).toContain(`could not move ${live} aside: EACCES: injected`);
      expect(versionOf(live)).toBe("0.2.0");
      expect(versionOf(keptDir)).toBe("0.1.0");
    }
    {
      const { live, keptDir } = installWithKept("0.2.0", "0.1.0");
      let renames = 0;
      const rename = (from: string, to: string): void => {
        renames += 1;
        if (renames >= 2) throw new Error(`injected ${renames}`);
        renameSync(from, to);
      };
      const outcome = rollbackBundleInstall(live, { reportedVersion: reports, rename });
      const [text, code] = renderBundleRollback(outcome);
      expect(code).toBe(1);
      const aside = /nor put the current install back: it is at (\S+); move it to /u.exec(text)?.[1];
      expect(aside, text).toBeDefined();
      expect(outcome).toMatchObject({ kind: "refused", strandedAt: aside });
      expect(text).toContain(`move it to ${live}.`);
      expect(text).not.toContain("Nothing was changed.");
      // Nothing was lost: the current release is at the path the message names, the kept one where it was.
      expect(versionOf(aside!)).toBe("0.2.0");
      expect(existsSync(live)).toBe(false);
      expect(versionOf(keptDir)).toBe("0.1.0");
    }
  });

  it("when only keeping the replaced release fails, the rollback stands and says where that release is", () => {
    const { live, keptDir } = installWithKept("0.2.0", "0.1.0");
    let renames = 0;
    const rename = (from: string, to: string): void => {
      renames += 1;
      if (renames === 3) throw new Error("injected");
      renameSync(from, to);
    };
    const outcome = rollbackBundleInstall(live, { reportedVersion: reports, rename });
    expect(outcome).toMatchObject({ kind: "rolled-back", fromVersion: "0.2.0", toVersion: "0.1.0" });
    const replacedAt = (outcome as { replacedAt: string }).replacedAt;
    expect(replacedAt).not.toBe(keptDir);
    expect(versionOf(replacedAt)).toBe("0.2.0");
    expect(versionOf(live)).toBe("0.1.0");
    expect(renderBundleRollback(outcome)[0]).toContain(`it was left at ${replacedAt}`);
  });

  it("reads the manifest's name, version and whether it is the registry package", () => {
    const { live } = installWithKept("0.2.0");
    expect(readInstallIdentity(live)).toEqual({ name: "@omega/cli", version: "0.2.0", registryPackage: false });
    writeFileSync(path.join(live, "package.json"), JSON.stringify({ name: "@futureagi/omega", version: "0.2.0", omegaRelease: {} }));
    expect(readInstallIdentity(live)).toEqual({ name: "@futureagi/omega", version: "0.2.0", registryPackage: true });
    expect(readInstallIdentity(path.join(live, "missing"))).toBeUndefined();
    expect(readFileSync(path.join(live, "omega.mjs"), "utf8")).toBe("export {};\n");
  });
});
