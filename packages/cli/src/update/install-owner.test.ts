import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { INSTALL_OWNER_FILE, INSTALL_OWNER_VERSION, installOwnerVerdict } from "./install-owner.js";

const SWAP_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "apply-bundle-swap.sh");
const roots: string[] = [];

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-owner-")));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** install.sh's receipt text for `installRoot` (install.sh write_artifact_owner). */
function receiptFor(installRoot: string, overrides: { install?: string; version?: string } = {}): string {
  return [
    overrides.version ?? INSTALL_OWNER_VERSION,
    "id=12345.1700000000",
    `install=${overrides.install ?? installRoot}`,
    "command=/home/user/.local/bin/omega",
    `target=${path.join(installRoot, "node_modules", ".bin", "omega")}`
  ].join("\n") + "\n";
}

/** A bundle install laid out as install.sh lays it out, at version `version`. */
function installShLayout(root: string, version = "0.0.1", receipt: string | null = receiptFor(root)): string {
  const pkg = path.join(root, "node_modules", "@omega", "cli");
  mkdirSync(pkg, { recursive: true });
  writeBundle(pkg, version);
  if (receipt !== null) writeFileSync(path.join(root, INSTALL_OWNER_FILE), receipt);
  return pkg;
}

interface BundleShape {
  /** Extra manifest fields, e.g. the registry package's name and release identity. */
  readonly manifest?: Record<string, unknown>;
  /** What `omega-launch.cjs --version` prints, when it is not the manifest's version. */
  readonly reports?: string;
  /** A file the bundle ships that this artifact leaves out. */
  readonly without?: "apply-bundle-swap.sh" | "held-name-guard.cjs";
  /** The bin without its exec bit (mode 0644), as a hand-made tarball can carry it. */
  readonly binNotExecutable?: boolean;
}

function writeBundle(dir: string, version: string, shape: BundleShape = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@omega/cli", version, bin: { omega: "./omega-launch.cjs" }, ...shape.manifest }));
  writeFileSync(path.join(dir, "omega-launch.cjs"), `process.stdout.write(${JSON.stringify(`${shape.reports ?? version}\n`)});\n`);
  chmodSync(path.join(dir, "omega-launch.cjs"), shape.binNotExecutable ? 0o644 : 0o755);
  writeFileSync(path.join(dir, "omega.mjs"), "export {};\n");
  if (shape.without !== "apply-bundle-swap.sh") {
    writeFileSync(path.join(dir, "apply-bundle-swap.sh"), "#!/bin/sh\n");
    chmodSync(path.join(dir, "apply-bundle-swap.sh"), 0o755);
  }
  if (shape.without !== "held-name-guard.cjs") writeFileSync(path.join(dir, "held-name-guard.cjs"), "module.exports = {};\n");
}

/** An npm-pack-shaped tarball (everything under package/) of a bundle at `version`. */
function bundleTarball(root: string, version: string, shape: BundleShape = {}): string {
  const stage = mkdtempSync(path.join(root, "next-"));
  writeBundle(path.join(stage, "package"), version, shape);
  const tarball = path.join(stage, `omega-cli-${version}.tgz`);
  execFileSync("tar", ["-czf", tarball, "-C", stage, "package"]);
  return tarball;
}

describe("installOwnerVerdict: only install.sh's install is install.sh's", () => {
  it("accepts <install dir>/node_modules/@omega/cli beside a matching receipt", () => {
    const root = scratch();
    expect(installOwnerVerdict(installShLayout(root))).toEqual({ ok: true, installRoot: root });
  });

  it("refuses the same layout with no receipt (a registry or hand-made install)", () => {
    const root = scratch();
    const verdict = installOwnerVerdict(installShLayout(root, "0.0.1", null));
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.reason).toContain(`there is no install.sh receipt at ${path.join(root, INSTALL_OWNER_FILE)}`);
  });

  it("refuses a directory that is not install.sh's layout, even beside a receipt", () => {
    const root = scratch();
    const unpacked = path.join(root, "omega");
    writeBundle(unpacked, "0.0.1");
    writeFileSync(path.join(root, INSTALL_OWNER_FILE), receiptFor(root));
    const verdict = installOwnerVerdict(unpacked);
    expect(verdict.ok === false && verdict.reason).toContain("is not where install.sh puts omega");
    // A registry package lives under its published scope, never @omega/cli.
    const registry = path.join(root, "lib", "node_modules", "@futureagi", "omega");
    writeBundle(registry, "0.0.1");
    expect(installOwnerVerdict(registry).ok).toBe(false);
  });

  it("refuses a receipt for another install, of another version, or a symlinked one", () => {
    const other = scratch();
    expect(installOwnerVerdict(installShLayout(other, "0.0.1", receiptFor(other, { install: "/elsewhere" }))).ok).toBe(false);
    const version = scratch();
    expect(installOwnerVerdict(installShLayout(version, "0.0.1", receiptFor(version, { version: "omega-cli-install-owner-v0" }))).ok).toBe(false);
    const linked = scratch();
    const pkg = installShLayout(linked, "0.0.1", null);
    const real = path.join(linked, "receipt.txt");
    writeFileSync(real, receiptFor(linked));
    symlinkSync(real, path.join(linked, INSTALL_OWNER_FILE));
    const verdict = installOwnerVerdict(pkg);
    expect(verdict.ok === false && verdict.reason).toContain("not a regular file");
  });

  it("refuses a path that does not exist", () => {
    expect(installOwnerVerdict(path.join(scratch(), "missing")).ok).toBe(false);
  });
});

describe("apply-bundle-swap.sh: the same ownership gate, as the last line of defence", () => {
  const swap = (tarball: string, installDir: string, version = "0.0.2") => spawnSync("sh", [SWAP_SCRIPT, tarball, installDir, version], { encoding: "utf8" });

  it("swaps install.sh's install to the new version, in place", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = swap(bundleTarball(root, "0.0.2"), pkg);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8")).version).toBe("0.0.2");
    expect(readFileSync(path.join(root, INSTALL_OWNER_FILE), "utf8")).toBe(receiptFor(root));
  });

  it("refuses install.sh's layout without its receipt and changes nothing", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1", null);
    const result = swap(bundleTarball(root, "0.0.2"), pkg);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("there is no install.sh receipt");
    expect(JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8")).version).toBe("0.0.1");
  });

  it("refuses a receipt naming another install and a bundle outside install.sh's layout", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1", receiptFor(root, { install: "/elsewhere" }));
    const tarball = bundleTarball(root, "0.0.2");
    const wrongOwner = swap(tarball, pkg);
    expect(wrongOwner.status).toBe(1);
    expect(wrongOwner.stderr).toContain("is not install.sh's receipt");
    const unpacked = path.join(root, "share", "omega");
    writeBundle(unpacked, "0.0.1");
    const outside = swap(tarball, unpacked);
    expect(outside.status).toBe(1);
    expect(outside.stderr).toContain("is not where install.sh puts omega");
    expect(JSON.parse(readFileSync(path.join(unpacked, "package.json"), "utf8")).version).toBe("0.0.1");
  });
});

describe("apply-bundle-swap.sh: the sha256 proves the bytes, so the swap also proves the artifact", () => {
  const swap = (tarball: string, installDir: string, version: string) => spawnSync("sh", [SWAP_SCRIPT, tarball, installDir, version], { encoding: "utf8" });
  const installedVersion = (pkg: string) => JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8")).version as string;
  /** After a refusal only the install itself is left beside it: no staging or moved-aside copy. */
  const onlyTheInstall = (pkg: string) => expect(readdirSync(path.dirname(pkg))).toEqual(["cli"]);

  it("refuses a tarball that is not the version the release server named", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = swap(bundleTarball(root, "0.0.1"), pkg, "9.9.9");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("its manifest says version 0.0.1, not 9.9.9");
    expect(installedVersion(pkg)).toBe("0.0.1");
    onlyTheInstall(pkg);
  });

  it("refuses a bundle whose code reports another version than its manifest", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = swap(bundleTarball(root, "0.0.2", { reports: "0.0.1" }), pkg, "0.0.2");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("it reports version 0.0.1, not 0.0.2");
    expect(installedVersion(pkg)).toBe("0.0.1");
    onlyTheInstall(pkg);
  });

  it("refuses the registry package, which install.sh would no longer recognise (or uninstall) as its own", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const registry = { name: "@futureagi/omega", omegaRelease: { version: 1, name: "@futureagi/omega" } };
    const result = swap(bundleTarball(root, "0.0.2", { manifest: registry }), pkg, "0.0.2");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("its manifest is named @futureagi/omega, not the bundle install.sh installs");
    expect(result.stderr).toContain("it is the package npm installs from a registry");
    expect(installedVersion(pkg)).toBe("0.0.1");
    onlyTheInstall(pkg);
    expect(JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8")).name).toBe("@omega/cli");
  });

  it("refuses a bundle whose bin is not executable: it would install, then every omega and install.sh uninstall would fail", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = swap(bundleTarball(root, "0.0.2", { binNotExecutable: true }), pkg, "0.0.2");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("omega-launch.cjs is not executable (mode 644)");
    expect(installedVersion(pkg)).toBe("0.0.1");
    onlyTheInstall(pkg);
  });

  it.each([
    ["apply-bundle-swap.sh", "it has no apply-bundle-swap.sh"],
    ["held-name-guard.cjs", "it has no held-name-guard.cjs"]
  ] as const)("refuses a bundle without %s", (file, refusal) => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = swap(bundleTarball(root, "0.0.2", { without: file }), pkg, "0.0.2");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(refusal);
    expect(installedVersion(pkg)).toBe("0.0.1");
    onlyTheInstall(pkg);
  });

  it("refuses a bundle whose bin is not its launcher", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = swap(bundleTarball(root, "0.0.2", { manifest: { bin: { omega: "../../evil.cjs" } } }), pkg, "0.0.2");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('its bin is "../../evil.cjs", not ./omega-launch.cjs');
    onlyTheInstall(pkg);
  });

  it("refuses to run without the expected version", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = spawnSync("sh", [SWAP_SCRIPT, bundleTarball(root, "0.0.2"), pkg], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("usage: apply-bundle-swap.sh <tarball> <install-dir> <version>");
    expect(installedVersion(pkg)).toBe("0.0.1");
    onlyTheInstall(pkg);
  });
});

describe("apply-bundle-swap.sh: Node's own warnings are not a verdict on the artifact", () => {
  /** An environment in which every Node process warns on stderr, in Node's words and in others. */
  const noisy = (root: string): NodeJS.ProcessEnv => {
    const file = path.join(root, "noise.cjs");
    writeFileSync(file, 'process.emitWarning("this feature is experimental"); process.stderr.write("another line on stderr\\n");\n');
    return { ...process.env, NODE_OPTIONS: `--require ${file}` };
  };
  const swap = (root: string, tarball: string, pkg: string) =>
    spawnSync("sh", [SWAP_SCRIPT, tarball, pkg, "0.0.2"], { encoding: "utf8", env: noisy(root) });
  const runs = (pkg: string) => execFileSync(process.execPath, [path.join(pkg, "omega-launch.cjs"), "--version"], { encoding: "utf8" }).trim();

  it("installs a good artifact", () => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = swap(root, bundleTarball(root, "0.0.2"), pkg);
    expect(result.status, result.stderr).toBe(0);
    expect(runs(pkg)).toBe("0.0.2");
  });

  const damaged: readonly (readonly [string, (root: string) => string, string])[] = [
    ["a missing file", (root) => bundleTarball(root, "0.0.2", { without: "held-name-guard.cjs" }), "refusing to install omega-cli-0.0.2.tgz: it has no held-name-guard.cjs"],
    ["two problems", (root) => bundleTarball(root, "0.0.2", { without: "held-name-guard.cjs", binNotExecutable: true }), "omega-launch.cjs is not executable (mode 644); it has no held-name-guard.cjs"],
    ["code of another version", (root) => bundleTarball(root, "0.0.2", { reports: "0.0.1" }), "it reports version 0.0.1, not 0.0.2"],
    ["an unreadable manifest", (root) => repacked(root, (dir) => writeFileSync(path.join(dir, "package.json"), "{")), "could not read the extracted artifact's package.json"],
    ["code that does not start", (root) => repacked(root, (dir) => writeFileSync(path.join(dir, "omega-launch.cjs"), "throw new Error('broken');\n")), "staged build failed its --version smoke check"],
    ["a cut-off download", (root) => { const tarball = bundleTarball(root, "0.0.2"); writeFileSync(tarball, readFileSync(tarball).subarray(0, 200)); return tarball; }, "could not extract"]
  ];
  it.each(damaged)("refuses %s, says why, and leaves the old version working", (_what, make, reason) => {
    const root = scratch();
    const pkg = installShLayout(root, "0.0.1");
    const result = swap(root, make(root), pkg);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(runs(pkg)).toBe("0.0.1");
    expect(readdirSync(path.dirname(pkg))).toEqual(["cli"]);
  });
});

/** A 0.0.2 tarball with one more change to its files. */
function repacked(root: string, change: (dir: string) => void): string {
  const stage = mkdtempSync(path.join(root, "damaged-"));
  writeBundle(path.join(stage, "package"), "0.0.2");
  change(path.join(stage, "package"));
  const tarball = path.join(stage, "omega-cli-0.0.2.tgz");
  execFileSync("tar", ["-czf", tarball, "-C", stage, "package"]);
  return tarball;
}
