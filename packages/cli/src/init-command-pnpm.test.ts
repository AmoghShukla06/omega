import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INIT_PNPM_PACKAGE_MANAGER, initCommand, type InitCommandResult, initSmallerDirPath } from "./init-command.js";

// RC walk G1 + G6. These tests only read the scaffold files and the printed output; no printed command runs, and
// nothing touches the network.

/** The pnpm the repository root pins: the scaffold pins the same one, so Corepack and pnpm's own switch pick it. */
const ROOT_PACKAGE_MANAGER = (JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8")
) as { readonly packageManager: string }).packageManager;
/** This checkout's packages/core, as the plan reports it (a realpath). */
const CHECKOUT_CORE = realpathSync(fileURLToPath(new URL("../../core", import.meta.url)));
const PINNED_PNPM = ROOT_PACKAGE_MANAGER.split("@")[1] ?? "";
/**
 * Walk 2 S2: the next steps say which pnpm the project needs and how to get it. RC walk E1: the install line says
 * that pnpm's own notices are safe to ignore, always. P2 row 5: where the user's pnpm (io.pnpmVersion) has another
 * major than the pin (or there is none), a `corepack enable` step comes before the install, with the Installation
 * guide's pnpm step as the no-corepack way; the pinned one, one with the pin's major (pnpm 9.7+ switches itself to the
 * pin), and one whose version could not be read get no such step.
 */
const PNPM_INSTALL_LINE = "  pnpm install        its build-script notices are safe to ignore";
/** Findings 10 and 14: the no-corepack way is the Installation guide's pnpm step (a folder the user owns), not npm i -g. */
const NO_COREPACK = "(no corepack? see the pnpm step in the Installation guide)";
const PNPM_COREPACK_LINES: ReadonlyArray<readonly [string, string | null | undefined, string | undefined]> = [
  ["the pinned pnpm", PINNED_PNPM, undefined],
  ["a same-major newer pnpm", "10.13.1", undefined],
  ["a same-major older pnpm", "10.0.0", undefined],
  ["an older major", "9.15.0", `  corepack enable     needs pnpm ${PINNED_PNPM}, found 9.15.0 ${NO_COREPACK}`],
  ["a newer major", "11.0.0", `  corepack enable     needs pnpm ${PINNED_PNPM}, found 11.0.0 ${NO_COREPACK}`],
  ["no pnpm", null, `  corepack enable     needs pnpm ${PINNED_PNPM}, no pnpm found ${NO_COREPACK}`],
  ["an unknown pnpm", undefined, undefined]
];
/** P2 row 4: the smaller starter, as a command into `<target>-py`, relative to the current folder. */
function smallerLine(target: string): string {
  const relative = initSmallerDirPath(target);
  const dir = relative.startsWith("-") ? `./${relative}` : relative;
  const word = /^[A-Za-z0-9_./:@%+][A-Za-z0-9_./:=@%+-]*$/u.test(dir) ? dir : `'${dir.replace(/'/g, "'\\''")}'`;
  return `Smaller, in Python (6 files): omega init ${word} --template langgraph-python`;
}
/** P2 row 8: a project linking this checkout says, right under the Template line, that it is not portable. */
const NOT_PORTABLE_LINE = "Not portable: package.json links this machine's Omega checkout by absolute path, so it installs only here, and only that checkout's omega serves it.";
const NEXT_HEADING = "Next:";

interface ScaffoldPackageJson {
  readonly dependencies: Readonly<Record<string, string>>;
  readonly packageManager?: string;
  readonly overrides?: Readonly<Record<string, string>>;
  readonly resolutions?: Readonly<Record<string, string>>;
}

/** The pnpm-workspace.yaml a project that links this checkout gets: its own workspace root, with its overrides. */
function expectedWorkspaceYaml(overrides: Readonly<Record<string, string>>): string {
  return [
    "# Written by omega init. This project is its own pnpm workspace, so pnpm does not join a workspace around it.",
    "# pnpm reads overrides here (pnpm 12 no longer reads package.json's \"pnpm\" field); package.json keeps",
    "# \"overrides\" and \"resolutions\" for other package managers. Omega packages are link: specs: a file: copy",
    "# would be a second @omega/core, which Studio refuses.",
    "packages:",
    "  - \".\"",
    ...(Object.keys(overrides).length === 0 ? [] : [
      "overrides:",
      ...Object.entries(overrides).map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`)
    ]),
    ""
  ].join("\n");
}

describe("omega init writes the pnpm settings where pnpm 10+ reads them (RC walk G1)", () => {
  it("the pnpm a scaffold pins is the one the repository root pins", () => {
    expect(INIT_PNPM_PACKAGE_MANAGER).toBe(ROOT_PACKAGE_MANAGER);
  });

  // pnpm 10.12.1 still merges package.json's "pnpm" field and "resolutions"; pnpm 12 reads only pnpm-workspace.yaml.
  let directory: string;

  beforeEach(async () => {
    directory = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-pnpm-")));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it("a project linking this checkout gets pnpm-workspace.yaml with its overrides and no pnpm field in package.json", async () => {
    const target = path.join(directory, "greeter");
    const result = JSON.parse((await init([target, "--json"])).stdout) as InitCommandResult;
    const pkg = await packageJsonOf(target);
    // RC walk F5: pnpm installs a file: directory as a COPY, and Studio refuses a second @omega/core ("Studio refused
    // project-core dependency loading."), so omega dev/serve failed on a fresh init project. A link: is the checkout's own.
    expect(pkg.dependencies["@omega/core"]).toBe(`link:${CHECKOUT_CORE}`);
    // pnpm 12 refuses `pnpm start` while package.json's "pnpm" field still holds overrides (ERR_PNPM_VERIFY_DEPS_BEFORE_RUN).
    expect(Object.hasOwn(pkg, "pnpm")).toBe(false);
    expect(pkg.packageManager).toBe(ROOT_PACKAGE_MANAGER);
    const overrides = pkg.overrides ?? {};
    // packages/core depends on @omega/memory as workspace:*, which only a pinned override resolves outside the checkout.
    expect(Object.keys(overrides)).toContain("@omega/memory");
    for (const [name, spec] of Object.entries(overrides)) expect(spec, `override for ${name}`).toMatch(/^link:\//u);
    expect(pkg.resolutions).toEqual(overrides);
    expect(await readFile(path.join(target, "pnpm-workspace.yaml"), "utf8")).toBe(expectedWorkspaceYaml(overrides));
    expect(result.files).toContain("pnpm-workspace.yaml");
  });

  it("a project pinned with OMEGA_INIT_CORE_DEPENDENCY gets no pnpm-workspace.yaml, and the same pinned pnpm", async () => {
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "workspace:*");
    const target = path.join(directory, "pinned");
    const result = JSON.parse((await init([target, "--json"])).stdout) as InitCommandResult;
    // A workspace:* pin only resolves inside an enclosing workspace, so the project must stay able to join one.
    expect(existsSync(path.join(target, "pnpm-workspace.yaml"))).toBe(false);
    expect(result.files).not.toContain("pnpm-workspace.yaml");
    const pkg = await packageJsonOf(target);
    expect(pkg.dependencies["@omega/core"]).toBe("workspace:*");
    expect(pkg.packageManager).toBe(ROOT_PACKAGE_MANAGER);
    expect(existsSync(path.join(target, ".npmrc"))).toBe(false);
  });

  it("a project linking this checkout gets pnpm-lock.yaml and a project .npmrc that keeps CI's frozen install on", async () => {
    // A project with overrides and no pnpm-lock.yaml fails a frozen install (--frozen-lockfile, or pnpm's CI default) with
    // ERR_PNPM_LOCKFILE_CONFIG_MISMATCH (rig walk S0). The scaffold comes with a lockfile that matches package.json and
    // pnpm-workspace.yaml (init-frozen-install.test.ts installs it), so its .npmrc leaves the frozen install on.
    const target = path.join(directory, "greeter");
    const result = JSON.parse((await init([target, "--json"])).stdout) as InitCommandResult;
    expect(await readFile(path.join(target, ".npmrc"), "utf8")).toBe([
      "# Written by omega init. pnpm-lock.yaml comes with the project and matches package.json and pnpm-workspace.yaml,",
      "# so an install with a frozen lockfile (pnpm install --frozen-lockfile, or CI=1) passes as is.",
      "# No newer-pnpm banner during install: the project pins its pnpm (package.json packageManager).",
      "update-notifier=false",
      ""
    ].join("\n"));
    expect(result.files).toContain(".npmrc");
    expect(result.files).toContain("pnpm-lock.yaml");
    // No credentials, registry or other setting: only (RC walk 4 R3) the notifier switch.
    expect((await readFile(path.join(target, ".npmrc"), "utf8")).split("\n").filter((line) => line !== "" && !line.startsWith("#"))).toEqual(["update-notifier=false"]);
  });

  it("the README install notes name pnpm-workspace.yaml, not package.json's pnpm field", async () => {
    const target = path.join(directory, "greeter");
    await init([target]);
    const readme = await readFile(path.join(target, "README.md"), "utf8");
    expect(readme).toContain("`pnpm-workspace.yaml`");
    expect(readme).not.toContain("pnpm.overrides");
    // The cited OMEGA_INIT_CORE_DEPENDENCY sentence stays as it was.
    expect(readme).toContain("dependency (or set `OMEGA_INIT_CORE_DEPENDENCY` and re-run `omega init`).");
  });

  it("the printed next steps keep pnpm install and say plainly how to get the pinned pnpm", async () => {
    const target = path.join(directory, "greeter");
    const lines = (await init([target])).stdout.split("\n");
    const at = lines.indexOf(NEXT_HEADING);
    expect(lines.slice(at + 1, at + 5)).toEqual([
      `  cd '${target}'`,
      // RC walk 4 R3 and E1: pnpm's own notices on that install are named as safe on the install line; no line under it.
      PNPM_INSTALL_LINE,
      "  omega dev           next: opens Studio; workflow runs wait for your approval under \"Waiting for you\"",
      "  omega run --spec omega.agent.json --input \"hello\"    runs the agent in this terminal"
    ]);
    // Said once, on the install line; no separate pnpm: line. P2 row 5: with the pinned pnpm there is nothing to get,
    // and the old npm install -g / newer-pnpm wording is gone.
    expect(lines.filter((line) => line.includes("safe to ignore"))).toEqual([PNPM_INSTALL_LINE]);
    expect(lines.some((line) => line.includes("npm install -g"))).toBe(false);
    expect(lines.some((line) => line.includes("newer-pnpm"))).toBe(false);
    expect(lines.some((line) => line.startsWith("pnpm: "))).toBe(false);
    expect(lines.some((line) => line.includes("corepack"))).toBe(false);
    // P2 rows 4 and 8: Created, Template, Smaller, then (this project links this checkout) Not portable, then Next:.
    expect(lines[0]).toMatch(/^Created greeter in .* \(\d+ files, echo model\)\.$/u);
    expect(lines[1]).toBe("Template: enterprise (--category), a support agent whose workflow asks for your approval.");
    expect(lines[2]).toBe(smallerLine(target));
    expect(lines[3]).toBe(NOT_PORTABLE_LINE);
    expect(at).toBe(4);
  });

  it.each(PNPM_COREPACK_LINES)("the next steps for %s say how to get the pinned pnpm, before the install (P2 row 5)", async (_label, version, corepack) => {
    const target = path.join(directory, "greeter");
    const asked: string[] = [];
    const lines = (await init([target], () => { asked.push("pnpm --version"); return version; })).stdout.split("\n");
    const at = lines.indexOf(NEXT_HEADING);
    // After cd: the corepack step (only for another pnpm major, or none), then the install line, which never changes.
    expect(lines.slice(at + 1, at + (corepack === undefined ? 3 : 4))).toEqual(
      corepack === undefined ? [`  cd '${target}'`, PNPM_INSTALL_LINE] : [`  cd '${target}'`, corepack, PNPM_INSTALL_LINE]
    );
    // Said once each: the notices on the install line, the corepack step with the Installation guide's pnpm step (when
    // there is one) on its own line. Finding 14: never a bare npm i -g, which fails with EACCES on a system Node.
    expect(lines.filter((line) => line.includes("safe to ignore"))).toEqual([PNPM_INSTALL_LINE]);
    expect(lines.some((line) => line.includes("npm i -g"))).toBe(false);
    expect(lines.filter((line) => line.includes("corepack"))).toEqual(corepack === undefined ? [] : [corepack]);
    expect(lines.some((line) => line.includes("npm install -g") || line.includes("newer-pnpm"))).toBe(false);
    // The human summary asks the seam once.
    expect(asked).toEqual(["pnpm --version"]);
    // The pin the project writes does not depend on the user's pnpm.
    expect((await packageJsonOf(target)).packageManager).toBe(ROOT_PACKAGE_MANAGER);
  });

  it("only another pnpm major gets the corepack step, and its no-corepack way is never npm i -g (findings 10 and 14)", async () => {
    for (const [name, found, step] of [
      ["same-major", "10.13.1", undefined],
      ["older-major", "9.15.0", `  corepack enable     needs pnpm ${PINNED_PNPM}, found 9.15.0 ${NO_COREPACK}`]
    ] as const) {
      const target = path.join(directory, name);
      const lines = (await init([target], () => found)).stdout.split("\n");
      expect(lines.filter((line) => line.includes("corepack")), name).toEqual(step === undefined ? [] : [step]);
      expect(lines.some((line) => line.includes("npm i -g") || line.includes("npm install -g")), name).toBe(false);
      expect(lines.some((line) => /https?:|hosted/iu.test(line)), name).toBe(false);
    }
  });

  it("--json never asks for the user's pnpm version and keeps its commands (P2 row 5)", async () => {
    const target = path.join(directory, "greeter");
    let asked = 0;
    const result = JSON.parse((await init([target, "--json"], () => { asked += 1; return "9.15.0"; })).stdout) as InitCommandResult;
    expect(asked).toBe(0);
    expect(result.commands).toContain("pnpm install");
    expect(JSON.stringify(result)).not.toContain("corepack");
  });

  it("a checkout CLI writing into a temp dir outside the checkout scaffolds with link: (keyed on the CLI origin, never the target)", async () => {
    // As project-structure.md's output-of markers do: the checkout-built CLI, `omega init "$TMPDIR/greeter"`.
    const checkoutRoot = path.dirname(path.dirname(CHECKOUT_CORE));
    const target = path.join(directory, "outside");
    expect(path.relative(checkoutRoot, target).startsWith("..")).toBe(true);
    const run = await init([target]);
    expect(run.stderr).not.toContain("aren't on npm yet");
    expect((await packageJsonOf(target)).dependencies["@omega/core"]).toBe(`link:${checkoutRoot}/packages/core`);
  });
});

describe("omega init's README leads with the one next command (RC walk G6)", () => {
  let directory: string;

  beforeEach(async () => {
    directory = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-readme-")));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("opens with Run it, then Install and Run, with what was created and the posture lower", async () => {
    const target = path.join(directory, "greeter");
    const result = JSON.parse((await init([target, "--json"])).stdout) as InitCommandResult;
    const readme = await readFile(path.join(target, "README.md"), "utf8");
    const lines = readme.split("\n");
    expect(lines.slice(0, 6)).toEqual([
      "# Greeter",
      "",
      "Generated by `omega init`.",
      "",
      "Run it: `pnpm install && omega dev` (`omega dev` opens Studio in your browser, or prints a link to open).",
      ""
    ]);
    expect(lines.filter((line) => line.startsWith("## "))).toEqual([
      // P2 row 6: Release sits between what was created and the posture.
      "## Install", "## Run", "## What Was Created", "## Release", "## First Run Posture", "## Lifecycle Workplan"
    ]);
    // P2 row 6: the Run block keeps only the try-it commands; JSON commands still list every command.
    const runBlock = readme.slice(readme.indexOf("## Run\n"), readme.indexOf("## What Was Created"));
    expect(runBlock).not.toContain("omega first-run");
    expect(runBlock).not.toContain("omega framework");
    expect(result.commands).toContain("omega first-run status --json");
    expect(readme.indexOf("## Release\n\nNeeded only before you deploy, not to try the agent. Check what is still missing:\n"))
      .toBeGreaterThan(readme.indexOf("## What Was Created"));
    expect(readme).not.toContain("Use `omega first-run evidence");
    // Every posture fact is still there, under its heading.
    const posture = readme.indexOf("## First Run Posture");
    expect(readme.indexOf(`Score: ${result.firstRun.score}%`)).toBeGreaterThan(posture);
    for (const item of result.firstRun.items) {
      expect(readme.indexOf(`- ${item.label}: ${item.status}. ${item.next}`)).toBeGreaterThan(posture);
    }
    const spec = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")) as { readonly model: string };
    expect(readme).toContain(`Model id: \`${spec.model}\`.`);
  });
});

async function init(
  args: readonly string[],
  // P2 row 5: the user's pnpm, injected; the default is the pinned one, never the VM's real pnpm.
  pnpmVersion: () => string | null | undefined = () => PINNED_PNPM
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await initCommand([...args, "--id", "greeter", "--name", "Greeter"], {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: (chunk: string) => void (stderr += chunk) },
    // Simulated host: no real confinement probe, Docker invocation or provider call.
    sandboxNetworkHost: { platform: "darwin", hasExecutable: () => true },
    pnpmVersion
  });
  expect(code, stderr).toBe(0);
  return { stdout, stderr };
}

async function packageJsonOf(target: string): Promise<ScaffoldPackageJson> {
  return JSON.parse(await readFile(path.join(target, "package.json"), "utf8")) as ScaffoldPackageJson;
}
