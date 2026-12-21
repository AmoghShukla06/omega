import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { sandboxExecFromProvider } from "./sandbox-provider-exec.js";

/**
 * Desktop UX round 5: words and waits. The build says it is working before the first slow step, the error for a
 * provider that cannot hold a desktop starts with the one thing to do, and the machine-exec docs show how to catch the
 * typed errors and what `close()` leaves behind. The look of the terminal and of the first frame is checked against a
 * real desktop in desktop-look.docker.test.ts.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const buildScript = path.join(root, "docker", "computer-use", "build.sh");
const BANNED = /\b(never|until|yet|always|hosted)\b|coming soon/iu;

const scratch = mkdtempSync(path.join(tmpdir(), "omega-cu-r5-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fakeDocker(): string {
  const bin = mkdtempSync(path.join(scratch, "bin-"));
  writeFileSync(path.join(bin, "docker"), [
    "#!/bin/sh",
    'case "$1" in',
    "  build) echo sha256:0123456789abcdef ;;",
    "  image) echo 652MB ;;",
    "esac",
    ""
  ].join("\n"));
  chmodSync(path.join(bin, "docker"), 0o755);
  return bin;
}

describe("desktop UX round 5 item 3: the build says it is working", () => {
  it("build.sh prints one line about the wait before the build starts, and keeps its two result lines", () => {
    const result = spawnSync("sh", [buildScript], { cwd: scratch, encoding: "utf8", env: { ...process.env, PATH: `${fakeDocker()}:${process.env.PATH ?? ""}` } });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("Building omega-computer-use:local (about a minute on first build)\n");
    expect(result.stdout).toBe("Built omega-computer-use:local (652 MB)\nNext: run the example, npx tsx examples/docs/integrations/tools/computer-use/machine-desktop.ts\n");
  });

  it("build.sh names the tag it was given in that line", () => {
    const result = spawnSync("sh", [buildScript, "desk:test"], { cwd: scratch, encoding: "utf8", env: { ...process.env, PATH: `${fakeDocker()}:${process.env.PATH ?? ""}` } });
    expect(result.stderr).toBe("Building desk:test (about a minute on first build)\n");
  });

  it("the root build:computer-use script prints a first line about the wait and keeps pnpm's own output in a log it shows on failure", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:computer-use"]).toBe("sh scripts/build-computer-use.sh");
    const script = read("scripts/build-computer-use.sh");
    expect(script).toMatch(/^echo "Building the computer-use provider and what it depends on \(about a minute on first build\)"$/mu);
    expect(script.includes('pnpm --filter "@omega/computer-use-provider..." build')).toBe(true);
    expect(script).toMatch(/> "\$log" 2>&1 &/u);
    expect(script).toMatch(/tail -n 40 "\$log"\n\s+echo "Build failed; the full log is \$log"\n\s+exit 1/u);
    expect(script).not.toMatch(/--silent|--reporter/u);
  });
});

describe("desktop UX round 5 item 4: the container-provider refusal leads with the action", () => {
  const refusal = (): Error & { reason?: string } => {
    try { sandboxExecFromProvider({ kind: "container" } as never, {} as never); } catch (cause) { return cause as Error & { reason?: string }; }
    throw new Error("expected a refusal");
  };

  it("starts with the single action and names createMachineDesktop and the docs", () => {
    const message = refusal().message;
    expect(message.split(/(?<=\.)\s/u)[0]).toMatch(/^Use createMachineDesktop\b/u);
    expect(message).toContain("await createMachineDesktop()");
  });

  it("keeps the reason code and the plain cause, and drops the internal terms and host paths", () => {
    const error = refusal();
    expect(error.name).toBe("ComputerDesktopError");
    expect(error.reason).toBe("provider_cannot_host_desktop");
    expect(error.message).toMatch(/new container for each command/u);
    expect(error.message).not.toMatch(/kind|createMachineExecSandboxProvider|machine-exec"|\/home\/|\/tmp\/|\/srv\/|\.mjs/u);
    expect(error.message).not.toMatch(BANNED);
  });
});

describe("desktop UX round 5 item 5: docs", () => {
  const docs = read("docs/public-docs/integrations/tools/computer-use.md");
  const optionsDocs = read("docs/public-docs/integrations/tools/computer-use-options.md");
  const start = optionsDocs.indexOf("## A desktop over the machine-exec provider");
  const section = optionsDocs.slice(start, optionsDocs.indexOf("\n## ", start + 10));

  it("shows catching the typed errors and reading the reason alone", () => {
    expect(section).toContain("ComputerDesktopError");
    expect(section).toMatch(/error\.reason/u);
    expect(section).not.toMatch(/error\.code/u);
    expect(section).toContain("provider_cannot_host_desktop");
    expect(section).toContain("catch (error)");
  });

  it("says what close() leaves behind and how to check", () => {
    expect(section).toMatch(/`close\(\)` leaves nothing behind/u);
    expect(section).toContain("docker ps -a --filter label=omega.machine.nonce=");
  });

  it("describes the first frame and the terminal as they look, and the refusal as it reads", () => {
    expect(section).toMatch(/first screenshot shows .*wallpaper/iu);
    expect(section).toMatch(/dark terminal/iu);
    expect(docs).not.toMatch(/its message points to `DockerDesktop`/u);
    expect(docs).toMatch(/message starts with `Use createMachineDesktop`/u);
  });

  it("uses none of the banned words in the section", () => {
    expect(section).not.toMatch(BANNED);
  });
});
