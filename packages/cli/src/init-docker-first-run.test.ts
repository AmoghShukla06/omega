import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initCommand, type InitCommandResult, initSmallerDirPath } from "./init-command.js";

vi.mock("./cli-origin.js", () => ({
  detectCliOrigin: () => ({ kind: "release", identity: { name: "@synthetic/omega", corePackage: "@synthetic/omega-core", version: "1.2.3" } })
}));

const BUILD = "docker build -t omega-agent-sandbox:latest ./sandbox";
// The same image recipe as docker/sandbox.Dockerfile, now usable without a source checkout.
const DOCKERFILE = String.raw`FROM node:22-bookworm-slim
WORKDIR /workspace
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 python3-pip ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && chown node:node /workspace
USER node
ENV NODE_ENV=production
CMD ["node", "--version"]
`;
const LOCAL_HOST = { platform: "darwin" as const, hasExecutable: () => true };
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-init-docker-first-run-"));
  // The release CLI's own version, given explicitly: without an explicit pin, init outside a checkout refuses (see
  // init-command-outside-checkout.test.ts); with it, the written project is the same release scaffold.
  vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "1.2.3");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function scaffold(args: string[], json = true): Promise<{ target: string; stdout: string }> {
  const target = path.join(root, "project");
  let stdout = "";
  expect(await initCommand([target, "--id", "docker-demo", "--name", "Demo", "--model", "echo", ...args, ...(json ? ["--json"] : [])], {
    stdout: { write: (chunk: string) => { stdout += chunk; } },
    stderr: { write: () => undefined }, sandboxNetworkHost: LOCAL_HOST,
    // P2 row 5: never the VM's real pnpm (this release project installs with npm anyway).
    pnpmVersion: () => "10.12.1"
  })).toBe(0);
  return { target, stdout };
}

describe("J21-002 provision the generated Docker image before first use", () => {
  // These inspect the actual generated project and commands; they never execute Docker or install packages.
  it.each(["docker", "auto"])("--sandbox %s provides a buildable image recipe and build step before start", async (mode) => {
    const { target, stdout } = await scaffold(["--sandbox", mode]);
    const result = JSON.parse(stdout) as InitCommandResult;
    const spec = JSON.parse(readFileSync(path.join(target, "omega.agent.json"), "utf8"));
    expect(spec.sandbox).toMatchObject({ mode: "docker", image: "omega-agent-sandbox:latest", root: ".omega/workspace", containerWorkspaceRoot: "/workspace", network: "full" });
    // BASE fails here: it asks the first docker create to resolve an unprovisioned repository-only tag.
    expect(result.commands).toContain(BUILD);
    expect(result.commands.indexOf(BUILD)).toBeLessThan(result.commands.indexOf("npm install"));
    expect(result.commands.indexOf(BUILD)).toBeLessThan(result.commands.indexOf("npm start"));
    expect(result.commands).not.toContain("docker pull omega-agent-sandbox:latest");
    expect(result.files).toContain("sandbox/Dockerfile");
    expect(readFileSync(path.join(target, "sandbox", "Dockerfile"), "utf8")).toBe(DOCKERFILE);
    // The build context is just the recipe, never the project root or its environment/state files.
    expect(readdirSync(path.join(target, "sandbox"))).toEqual(["Dockerfile"]);
    const readme = readFileSync(path.join(target, "README.md"), "utf8");
    // P2 row 6: the Run block is the JSON commands minus the cd and every `omega first-run` / `omega framework`
    // command; the build step stays in it, first. Those release commands are in the README's Release section.
    const projectCommands = result.commands.filter((command) => !command.startsWith("cd ")
      && !command.startsWith("omega first-run") && !command.startsWith("omega framework"));
    expect(projectCommands[0]).toBe(BUILD);
    expect(readme).toContain(`## Run\n\n\`\`\`bash\n${projectCommands.join("\n")}\n\`\`\`\n`);
    // --json commands are unchanged: they still carry the release commands.
    expect(result.commands).toContain("omega first-run status --json");
    expect(result.commands).toContain("omega framework check .omega/framework/docker-demo/omega.framework.json --json");
    expect(readme).toContain([
      "## Release",
      "",
      "Needed only before you deploy, not to try the agent. Check what is still missing:",
      "",
      "```bash",
      "omega first-run status --json",
      "omega framework check .omega/framework/docker-demo/omega.framework.json --json",
      "omega framework commands .omega/framework/docker-demo/omega.framework.json --script",
      "```",
      ""
    ].join("\n"));
    // P2 row 6: the Release section ends by saying what `omega first-run status` lists, then the posture follows.
    expect(readme).toContain("\n\n`omega first-run status` lists each deploy check and what is still missing.\n\n## First Run Posture\n");
    expect(readme).not.toContain("checks the generated first-run posture against local credentials");
    expect(readme).not.toContain("Use `omega first-run evidence");
    expect(readme.split("\n").filter((line) => line.startsWith("## "))).toEqual([
      "## Install", "## Run", "## What Was Created", "## Release", "## First Run Posture", "## Lifecycle Workplan"
    ]);
  });

  it("explicit Docker on a personal brief provisions the same image", async () => {
    const { stdout } = await scaffold(["--sandbox", "docker", "--category", "personal"]);
    expect((JSON.parse(stdout) as InitCommandResult).commands).toContain(BUILD);
  });

  it("the human next steps include the build before the generated start command", async () => {
    const { target, stdout } = await scaffold(["--sandbox", "docker"], false);
    expect(stdout).toContain(`  ${BUILD}\n`);
    expect(stdout.indexOf(BUILD)).toBeLessThan(stdout.indexOf("  npm start\n"));
    const lines = stdout.split("\n");
    // P2 row 4: the template is on its own line, not on the Created line; the smaller starter is the next line, as a
    // command into `<target>-py`, relative to the current folder (a temp-dir path with only safe characters: bare).
    expect(lines[0]).toMatch(/^Created docker-demo in .* \(\d+ files, echo model\)\.$/u);
    expect(lines[1]).toBe("Template: enterprise (--category), a support agent whose workflow asks for your approval.");
    expect(lines[2]).toBe(`Smaller, in Python (6 files): omega init ${initSmallerDirPath(target)} --template langgraph-python`);
    expect(lines[3]).toBe("Next:");
    // P2 row 8: a pinned release dependency links no checkout, so no Not portable line.
    expect(stdout).not.toContain("Not portable");
    // P2 row 5: an npm project gets no pnpm note.
    expect(stdout).not.toContain("corepack");
    // P2 row 3: the Checks line is last and names deploy checks.
    expect(lines.filter((line) => line !== "").at(-1)).toMatch(/^Checks: \d of \d deploy checks ready( \(needed only before you deploy, not to try the agent\))?\. Details: omega first-run status$/u);
  });

  it.each(["none", "local"])("--sandbox %s does not generate or build a Docker image", async (mode) => {
    const { target, stdout } = await scaffold(["--sandbox", mode]);
    const result = JSON.parse(stdout) as InitCommandResult;
    expect(result.commands.some((command) => command.startsWith("docker "))).toBe(false);
    expect(existsSync(path.join(target, "sandbox", "Dockerfile"))).toBe(false);
  });

  it("the existing public-image host fallback still pulls rather than builds", async () => {
    const target = path.join(root, "host-fallback");
    let stdout = "";
    await initCommand([target, "--model", "echo", "--json"], {
      stdout: { write: (chunk: string) => { stdout += chunk; } }, stderr: { write: () => undefined },
      sandboxNetworkHost: { platform: "win32", probeDocker: () => ({ usable: true, serverVersion: "29.2.1" }) }
    });
    const result = JSON.parse(stdout) as InitCommandResult;
    expect(result.commands).toContain("docker pull node:22-bookworm");
    expect(result.commands).not.toContain(BUILD);
    expect(existsSync(path.join(target, "sandbox", "Dockerfile"))).toBe(false);
  });

  it("does not overwrite a user's existing sandbox recipe without --force", async () => {
    const target = path.join(root, "project");
    mkdirSync(path.join(target, "sandbox"), { recursive: true });
    writeFileSync(path.join(target, "sandbox", "Dockerfile"), "FROM synthetic-user-image\n");
    await expect(initCommand([target, "--sandbox", "docker"], { stdout: { write: () => undefined } })).rejects.toThrow(/would overwrite existing files: sandbox\/Dockerfile/);
    expect(readFileSync(path.join(target, "sandbox", "Dockerfile"), "utf8")).toBe("FROM synthetic-user-image\n");
  });
});
