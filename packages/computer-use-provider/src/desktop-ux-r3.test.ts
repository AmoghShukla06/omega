import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const buildScript = path.join(root, "docker", "computer-use", "build.sh");
const NEXT_LINE = "Next: run the example, npx tsx examples/docs/integrations/tools/computer-use/machine-desktop.ts";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-cu-build-sh-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A stand-in `docker` on PATH: records its argv, prints an image id for `build -q` and a size for `image ls`. */
function fakeDocker(mode: "ok" | "fail"): string {
  const bin = mkdtempSync(path.join(scratch, "bin-"));
  writeFileSync(path.join(bin, "docker"), [
    "#!/bin/sh",
    'printf \'%s\\n\' "$*" >> "$FAKE_DOCKER_LOG"',
    'case "$1" in',
    mode === "ok"
      ? "  build) echo sha256:0123456789abcdef ;;"
      : "  build) echo 'ERROR: failed to solve: process \"/bin/sh -c apt-get update\" did not complete successfully: exit code: 100' >&2; exit 1 ;;",
    mode === "ok" ? "  image) echo 652MB; echo 1.2GB ;;" : "  image) echo 652MB ;;",
    "esac",
    ""
  ].join("\n"));
  chmodSync(path.join(bin, "docker"), 0o755);
  return bin;
}

function runBuild(bin: string, args: string[] = []) {
  return spawnSync("sh", [buildScript, ...args], { cwd: scratch, encoding: "utf8", env: { ...process.env, FAKE_DOCKER_LOG: path.join(bin, "argv.log"), PATH: `${bin}:${process.env.PATH ?? ""}` } });
}

describe("desktop UX round 3: one build command for the packages", () => {
  it("has a root build:computer-use script that builds the provider and what it depends on", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:computer-use"]).toBe("sh scripts/build-computer-use.sh");
    const script = read("scripts/build-computer-use.sh");
    expect(script).toMatch(/^pnpm (?:\S+ )*--filter "@omega\/computer-use-provider\.\.\." .*build.* > "\$log" 2>&1 &$/mu);
    expect(script).toMatch(/echo "Built\. Next: sh docker\/computer-use\/build\.sh"$/mu);
  });

  it("links the provider into the root, so the example build.sh names next resolves its import from the repository root", () => {
    const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
    expect(pkg.devDependencies["@omega/computer-use-provider"]).toBe("workspace:*");
    expect(existsSync(path.join(root, "node_modules", "@omega", "computer-use-provider", "package.json"))).toBe(true);
  });
});

describe("desktop UX round 3: docker/computer-use/build.sh", () => {
  it("is a POSIX sh script with set -eu that builds quietly and prints the two result lines", () => {
    expect(existsSync(buildScript)).toBe(true);
    const text = readFileSync(buildScript, "utf8");
    expect(text.split("\n")[0]).toBe("#!/bin/sh");
    expect(text).toMatch(/^set -eu$/m);
    expect(text).toContain('docker build -q -t "$tag" "$(dirname "$0")"');
    expect(text).toContain('tag="${1:-omega-computer-use:local}"');
    expect(text).toContain("docker image ls --format '{{.Size}}'");
    expect(text).toContain('echo "Built $tag ($size)"');
    expect(text).toContain(`echo "${NEXT_LINE}"`);
  });

  it("prints exactly the built tag with its size and the next step, and builds the script's own folder", () => {
    const bin = fakeDocker("ok");
    const result = runBuild(bin);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`Built omega-computer-use:local (652 MB)\n${NEXT_LINE}\n`);
    const calls = readFileSync(path.join(bin, "argv.log"), "utf8").trim().split("\n");
    expect(calls[0]).toBe(`build -q -t omega-computer-use:local ${path.dirname(buildScript)}`);
    expect(calls[1]).toBe("image ls --format {{.Size}} omega-computer-use:local");
  });

  it("looks up name:latest for a name with no tag and prints one size even when docker lists more rows", () => {
    const bin = fakeDocker("ok");
    const result = runBuild(bin, ["desk"]);
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe("Built desk (652 MB)");
    expect(readFileSync(path.join(bin, "argv.log"), "utf8")).toContain("image ls --format {{.Size}} desk:latest");
  });

  it("takes another tag as its first argument", () => {
    const result = runBuild(fakeDocker("ok"), ["desk:test"]);
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe("Built desk:test (652 MB)");
  });

  it("exits non-zero with docker's own error and prints no result lines when the build fails", () => {
    const result = runBuild(fakeDocker("fail"));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ERROR: failed to solve");
    expect(result.stdout).toBe("");
  });
});

describe("desktop UX round 3: the first frame reads as a started desktop", () => {
  it("labels the task bar with a static Omega desktop label and no launcher", () => {
    const jwmrc = read("docker/computer-use/jwmrc.xml");
    const tray = /<Tray[^>]*>([\s\S]*?)<\/Tray>/u.exec(jwmrc)?.[1] ?? "";
    expect(tray).toMatch(/<Clock format="Omega desktop"\s*\/>/u);
    // A label only: no button that starts a program, no root menu.
    expect(jwmrc).not.toMatch(/<TrayButton|<RootMenu|exec:/u);
  });
});

describe("desktop UX round 3: docs", () => {
  const docs = read("docs/public-docs/integrations/tools/computer-use-options.md");
  const start = docs.indexOf("## A desktop over the machine-exec provider");
  const section = docs.slice(start, docs.indexOf("\n## ", start + 10));

  it("builds with the one-word package script and the image script in the machine-exec section", () => {
    expect(start).toBeGreaterThan(0);
    expect(section).toContain("pnpm -s build:computer-use");
    expect(section).toContain("sh docker/computer-use/build.sh");
    expect(section).toContain("Ignored build scripts: esbuild");
    expect(section).not.toContain('--filter "@omega/computer-use-provider..."');
  });

  it("uses none of the banned words in the lines it adds", () => {
    const added = section.split("\n").filter((line) => /build:computer-use|build\.sh|esbuild/u.test(line)).join("\n");
    expect(added).not.toMatch(/\b(never|until|yet|always|hosted)\b|coming soon/iu);
  });
});
