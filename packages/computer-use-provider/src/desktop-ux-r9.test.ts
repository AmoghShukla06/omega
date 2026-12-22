import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const buildScript = path.join(root, "docker", "computer-use", "build.sh");
const EXAMPLE = "examples/docs/integrations/tools/computer-use/machine-desktop.ts";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-cu-r9-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fakeDocker(): string {
  const bin = mkdtempSync(path.join(scratch, "bin-"));
  writeFileSync(path.join(bin, "docker"), ["#!/bin/sh", 'case "$1" in', "  build) echo sha256:0123 ;;", "  image) echo 652MB ;;", "esac", ""].join("\n"));
  chmodSync(path.join(bin, "docker"), 0o755);
  return bin;
}
const runBuild = (args: string[] = []) => spawnSync("sh", [buildScript, ...args], { cwd: scratch, encoding: "utf8", env: { ...process.env, PATH: `${fakeDocker()}:${process.env.PATH ?? ""}` } });

describe("desktop UX round 9 item 3: the Next line names the real example path", () => {
  it("names the example file in the line for a tag other than the default, with no placeholder", () => {
    const result = runBuild(["desk:test"]);
    expect(result.status).toBe(0);
    const next = result.stdout.split("\n").find((line) => line.startsWith("Next:")) ?? "";
    expect(next).toContain(EXAMPLE);
    expect(next).toContain('createMachineDesktop({ image: "desk:test" })');
    expect(next).not.toMatch(/<[^>]*>/u);
  });

  it("keeps the default tag's line", () => {
    expect(runBuild().stdout).toContain(`Next: run the example, npx tsx ${EXAMPLE}\n`);
  });
});

describe("desktop UX round 9 item 4: the package build ends with the next step", () => {
  it("build:computer-use prints one closing line that names the image build", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:computer-use"]).toBe("sh scripts/build-computer-use.sh");
    expect(read("scripts/build-computer-use.sh")).toMatch(/echo "Built\. Next: sh docker\/computer-use\/build\.sh"\n(?:else|fi)/u);
  });
});

describe("desktop UX round 9 items 5 and 6: docs", () => {
  const docs = read("docs/public-docs/integrations/tools/computer-use-options.md");
  const example = read(EXAMPLE);

  it("explains the esbuild notice right after the install command", () => {
    const after = docs.slice(docs.indexOf("pnpm install\n```"));
    expect(after.slice(0, 400)).toContain("Ignored build scripts: esbuild");
  });

  it("shows try/finally close() and says what nonce is for, and the example matches the docs block", () => {
    expect(example).toMatch(/try \{[\s\S]*\} finally \{\s*const result = await close\(\);/u);
    expect(docs).toContain("`nonce` is the value of the `omega.machine.nonce` label");
    const block = /<!-- include: examples\/docs\/integrations\/tools\/computer-use\/machine-desktop\.ts#L2-L\d+ -->\n```ts\n([\s\S]*?)```/u.exec(docs)?.[1] ?? "";
    expect(block.trimEnd()).toBe(example.split("\n").slice(1).join("\n").trimEnd());
  });

  it("prints what close() removed", () => {
    expect(example).toMatch(/Desktop closed: stopped the desktop, removed the workspace and the machine/u);
  });
});

describe("desktop UX round 9 item 1: two wallpapers and a watcher", () => {
  it("builds a wallpaper without the hint, ships it, and starts the watcher with the window manager", () => {
    expect(read("docker/computer-use/wallpaper.py")).toMatch(/bare_out/u);
    const dockerfile = read("docker/computer-use/Dockerfile");
    expect(dockerfile).toContain("/tmp/wallpaper-bare.png");
    expect(dockerfile).toContain("omega-window-background");
    const entry = read("docker/computer-use/entrypoint.sh");
    expect(entry.indexOf("omega-window-background")).toBeGreaterThan(entry.indexOf("jwm >"));
    expect(entry.indexOf("omega-window-background")).toBeLessThan(entry.indexOf("touch /tmp/omega-desktop-ready"));
    expect(read("docker/computer-use/window-background.sh")).toContain("_NET_CLIENT_LIST");
  });
});
