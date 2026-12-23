/**
 * Omega's launcher restarts Omega once when a proxy is configured, and waits above it. That process is not an Omega that
 * runs a tool, so a command the person typed is not refused for it (tool-call-ancestry.ts); a command an Omega runs still is.
 *
 * Real processes, for the source launcher (`bin/omega.mjs`'s checks) and the packaged one (`omega-launch.cjs`): each
 * starts a small Omega that prints what the check says about itself, or runs one command as a tool would. Every command
 * runs with the `OMEGA_TOOL_CALL` marker unset, so only the parent chain is left to decide. Nothing reaches the network.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { omegaToolCallContext, processAncestry } from "./tool-call-ancestry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "../..");
const url = (file: string): string => JSON.stringify(pathToFileURL(file).href);

/** The small Omega: `run <program> <args>` runs a command as a tool would; anything else prints the check's answer. */
const OMEGA = [
  'import { spawnSync } from "node:child_process";',
  'process.title = "omega";',
  "const args = process.argv.slice(2);",
  'if (args[0] === "run") process.exit(spawnSync(args[1], args.slice(2), { stdio: "inherit" }).status ?? 1);',
  `const { omegaToolCallContext, processAncestry } = await import(${url(path.join(here, "tool-call-ancestry.ts"))});`,
  'const context = omegaToolCallContext(process.env, processAncestry()) ?? "none";',
  'process.stdout.write(`${JSON.stringify({ context, restarted: process.env.OMEGA_TEST_RESTARTS !== undefined && process.env.NODE_USE_ENV_PROXY === "1" })}\\n`);',
  "",
].join("\n");

let root: string;
const launchers: Record<string, string> = {};

beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-restart-")));
  const source = path.join(root, "source");
  const packaged = path.join(root, "packaged");
  mkdirSync(source);
  mkdirSync(packaged);
  writeFileSync(
    path.join(source, "omega.mjs"),
    `await import(${url(path.join(cli, "bin/check-node.mjs"))});\n${OMEGA}`,
  );
  const { renderOmegaLauncher } = (await import(
    pathToFileURL(path.join(cli, "scripts/launcher-env-file.mjs")).href
  )) as {
    renderOmegaLauncher(input: {
      minNodeMajor: number;
      minNodeMinor: number;
      minNodeVersion: string;
    }): string;
  };
  writeFileSync(
    path.join(packaged, "omega-launch.cjs"),
    renderOmegaLauncher({ minNodeMajor: 22, minNodeMinor: 18, minNodeVersion: "22.18" }),
  );
  writeFileSync(path.join(packaged, "omega.mjs"), OMEGA);
  launchers["source"] = path.join(source, "omega.mjs");
  launchers["packaged"] = path.join(packaged, "omega-launch.cjs");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PROXY = { HTTPS_PROXY: "http://127.0.0.1:9", OMEGA_TEST_RESTARTS: "1" };

/** Start a launcher from this process, as a shell would. */
function start(launcher: string, args: readonly string[], extra: Record<string, string>) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "OMEGA_TOOL_CALL",
    "NODE_USE_ENV_PROXY",
    "NODE_OPTIONS",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
  ])
    delete env[name];
  const result = spawnSync(process.execPath, [launcher, ...args], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout: 20_000,
  });
  const line = result.stdout
    .replace(/\r/g, "")
    .split("\n")
    .find((text) => text.startsWith("{"));
  expect(line, `${result.stdout}${result.stderr}`).toBeDefined();
  return JSON.parse(line!) as { readonly context: string; readonly restarted: boolean };
}

/** `node <launcher>` with variables set or unset for it, as a tool's command line. */
const command = (launcher: string, ...env: readonly string[]): string[] => [
  "env",
  ...env,
  process.execPath,
  launcher,
];

const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
const restarts = major >= 24 || (major === 22 && minor >= 21);
const underOmega = omegaToolCallContext(process.env, processAncestry()) !== undefined;
const STARTED_BY_OMEGA = /^an Omega process started it \(pid \d+: omega\)$/;

describe.skipIf(process.platform === "win32" || !restarts).each(["source", "packaged"])(
  "the %s launcher's restart for a proxy",
  (kind) => {
    it.skipIf(underOmega)(
      "a command the person typed is not taken for a tool call",
      () => {
        expect(start(launchers[kind]!, [], PROXY)).toEqual({ context: "none", restarted: true });
      },
      30_000,
    );

    it("a command an Omega runs is, when both were restarted", () => {
      const inner = command(launchers[kind]!, "-u", "NODE_USE_ENV_PROXY");
      expect(start(launchers[kind]!, ["run", ...inner], PROXY)).toEqual({
        context: expect.stringMatching(STARTED_BY_OMEGA),
        restarted: true,
      });
    }, 30_000);

    it("and through `script`, which gives it a terminal", () => {
      const inner = command(launchers[kind]!, "-u", "NODE_USE_ENV_PROXY");
      const terminal =
        process.platform === "darwin"
          ? ["script", "-q", "/dev/null", ...inner]
          : ["script", "-q", "-e", "-c", inner.map((word) => `'${word}'`).join(" "), "/dev/null"];
      expect(start(launchers[kind]!, ["run", ...terminal], PROXY).context).toMatch(
        STARTED_BY_OMEGA,
      );
    }, 30_000);

    it("environment variables alone do not change the answer: an Omega with no proxy runs a command that sets them", () => {
      const inner = command(
        launchers[kind]!,
        "NODE_USE_ENV_PROXY=1",
        "HTTPS_PROXY=http://127.0.0.1:9",
      );
      expect(start(launchers[kind]!, ["run", ...inner], {}).context).toMatch(STARTED_BY_OMEGA);
    }, 30_000);
  },
);
