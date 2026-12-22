import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DEPLOY_FLAGS, deployCommand, parseDeployArgs, type DeployCommandIo } from "./deploy-command.js";
import { deployEnvHelp, deployEnvUsage } from "./deploy-env.js";
import { blockAt } from "./ts-source-reader.js";

// Help truth for `omega deploy env set|unset --local-docker`: what the usage, the flag list and the examples print is what
// the parser takes. Synthetic only: the change seam is mocked, so no Docker, record or network is reached.
const local = vi.hoisted(() => ({ change: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({ ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"), changeLocalDockerEnv: local.change }));
const cwd = mkdtempSync(path.join(tmpdir(), "omega-r6-env-help-"));
afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });
const parse = (args: readonly string[]) => parseDeployArgs(args, cwd, {});
const flagsOf = (line: string) => new Set(line.match(/--[a-z][a-z-]*/g) ?? []);
const usageLine = (text: string, verb: string) => text.split("\n").map((line) => line.trim()).find((line) => line.startsWith(`omega deploy env ${verb} --local-docker `));
/** A usage line as the argv it describes: every optional part given once, placeholders filled. */
function argvOf(line: string): string[] {
  const concrete = line.replace(/^omega deploy /, "").replace(/--secret NAME/g, "--secret S").replace(/--env NAME=value/g, "--env B=2")
    .replace(/NAME=value/g, "A=1").replace(/\bNAME\b/g, "A").replace(/<dir>/g, cwd).replace(/<name>/g, "ux").replace(/<env>/g, "staging").replace(/<prefix>/g, "omega-ux").replace(/<seconds>/g, "30")
    .replace(/\.\.\./g, "").replace(/[[\]()]/g, " ");
  // An alternation `(a | b | c)` is one or more of them: give every one.
  return concrete.split(/\s+/).filter((token) => token !== "" && token !== "|");
}
/** The value a flag takes in a probe. */
const sample: Record<string, string> = { "--project": ".", "--name": "ux", "--env-name": "staging", "--env": "B=2", "--secret": "S", "--timeout": "30", "--release-timeout": "30", "--prefix": "omega-ux" };
const base = (verb: "set" | "unset") => ["env", verb, "--local-docker", "--name", "ux", verb === "set" ? "A=1" : "A", "--yes"];
const accepted = (verb: "set" | "unset", name: string, value: string | undefined) => { try { parse([...base(verb), name, ...(value === undefined ? [] : [sample[name] ?? "v"])]); return true; } catch { return false; } };
// The shared parser takes these for every action; a local env change reads none of them, so its usage names none.
const IGNORED = new Set(["--token-file", "--no-project-env", "--no-studio", "--runtime-image", "--base-image", "--rebuild-runtime", "--keep-data", "--idempotency-key", "--org", "--workspace", "--allow-secret-file"]);

describe("R6 omega deploy env set/unset --local-docker help matches the parser", () => {
  it.each(["set", "unset"] as const)("every flag in the env %s --local-docker usage is taken, and every flag it takes that the change reads is in the usage", (verb) => {
    const line = usageLine(deployEnvUsage(), verb);
    expect(line).toBeDefined();
    const shown = flagsOf(line!);
    for (const flag of shown) {
      const row = DEPLOY_FLAGS.find((item) => item.names.includes(flag));
      expect(row, flag).toBeDefined();
      expect(accepted(verb, flag, row!.value), flag).toBe(true);
    }
    for (const row of DEPLOY_FLAGS) {
      const flag = row.names[0]!;
      if (accepted(verb, flag, row.value) && !IGNORED.has(flag)) expect([...shown], flag).toContain(flag);
    }
    // The release command keeps its recorded limit: --release-timeout is refused here, so it is not shown.
    expect(accepted(verb, "--release-timeout", "<seconds>")).toBe(false);
    expect(line).not.toContain("--release-timeout");
  });

  it.each(["set", "unset"] as const)("the env %s --local-docker usage line parses as printed", (verb) => {
    const argv = argvOf(usageLine(deployEnvUsage(), verb)!);
    expect(parse(argv)).toMatchObject({ action: "env", envAction: verb, target: "local-docker", name: "ux", envName: "staging", prefix: "omega-ux", timeoutSeconds: 30, yes: true, json: true, skipReleaseCommand: true,
      // Round 11: unset --secret NAME drops NAME, the same as the argument NAME, so no secret value is read for it.
      ...(verb === "set" ? { secrets: ["S"] } : { secrets: [], envUnset: ["A", "S"] }) });
  });

  it("env set takes a setting as NAME=value and as --env NAME=value, and the usage shows both", () => {
    expect(parse(["env", "set", "--local-docker", "--name", "ux", "FEATURE=on", "--env", "LOG_LEVEL=debug", "--yes"]).env).toEqual({ FEATURE: "on", LOG_LEVEL: "debug" });
    const line = usageLine(deployEnvUsage(), "set")!;
    expect(line).toMatch(/(^|[\s([|])NAME=value/);
    expect(line).toContain("--env NAME=value");
    // unset refuses --env NAME=value, so its usage does not offer it.
    expect(() => parse(["env", "unset", "--local-docker", "--name", "ux", "--env", "A=1", "--yes"])).toThrow(/unset takes setting NAMEs/);
    expect(usageLine(deployEnvUsage(), "unset")).not.toContain("--env ");
  });

  it("every flag in the local env set/unset usage is in the help's Flags list", () => {
    const help = deployEnvHelp();
    const flags = help.slice(help.indexOf("\nFlags:\n"), help.indexOf("\n\n", help.indexOf("\nFlags:\n") + 1)).split("\n").map((row) => row.trim().split(" ")[0]);
    for (const verb of ["set", "unset"]) for (const flag of flagsOf(usageLine(deployEnvUsage(), verb)!)) expect(flags, flag).toContain(flag);
  });

  it("the local Docker examples parse as printed", () => {
    const help = deployEnvHelp().split("\n");
    const start = help.indexOf("Examples (local Docker):");
    expect(start).toBeGreaterThan(0);
    const examples = help.slice(start + 1).filter((line) => line.startsWith("  omega deploy env ")).map((line) => line.trim());
    expect(examples).toEqual(expect.arrayContaining([
      "omega deploy env set --local-docker --name ux FEATURE=on LOG_LEVEL=debug --yes",
      "omega deploy env set --local-docker --name ux --env FEATURE=on --skip-release-command --yes",
      "omega deploy env unset --local-docker --name ux FEATURE --yes"
    ]));
    for (const example of examples) {
      const argv = example.replace(/^omega deploy /, "").split(" ");
      expect(parse(argv), example).toMatchObject({ action: "env", target: "local-docker", name: "ux" });
    }
  });

  it("the full reference in cli-main prints the same local env set/unset forms", () => {
    const source = readFileSync(new URL("./cli-main.ts", import.meta.url), "utf8");
    const body = blockAt(source.slice(source.indexOf("function fullHelpText()")), 0)!;
    for (const verb of ["set", "unset"]) expect(usageLine(body, verb), verb).toBe(usageLine(deployEnvUsage(), verb));
  });

  it.each(["env set --help", "env unset --help", "env set -h", "env set --local-docker --name ux FEATURE=on --help", "env --help"])("omega deploy %s prints its help (env set/unset: the verb's own page since round 7, S15; env: the env page) and changes nothing", async (command) => {
    const args = command.split(" ");
    const out: string[] = [], err: string[] = [];
    const io: DeployCommandIo = { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} };
    expect(await deployCommand(args, io)).toBe(0);
    const pages = await import("./deploy-command-help.js");
    expect(out.join("\n")).toBe(args[1] === "set" ? pages.envSetHelp() : args[1] === "unset" ? pages.envUnsetHelp() : deployEnvHelp());
    expect(err).toEqual([]);
    expect(local.change).not.toHaveBeenCalled();
  });
});
