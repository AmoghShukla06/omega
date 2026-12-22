// Round 7, S15 (help accuracy): each local command's --help prints its own page, and the page lists exactly the flags the
// parser takes for that command. The parity is mechanical: the page's "Flags" lines are read as printed by deployCommand
// (round 8: no "Also accepted (no effect here)" line; such flags are refused), and every DEPLOY_FLAGS name is probed
// through parseDeployArgs with a valid sample value. Synthetic only: parsing reads no record (cwd is an empty temp folder), and help runs no Docker.
// One exception: --allow-secret-file parses for every command, but only a deploy bundles the project, so only its page lists it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEPLOY_FLAGS, deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployEnvHelp } from "./deploy-env.js";
import { deployShortHelp, wantsFullDeployHelp, withDeployHelpIndex } from "./deploy-walk-output.js";

// Imported inside each test, so each fails by its own name while the module is absent.
const pages = () => import("./deploy-command-help.js");

const cwd = mkdtempSync(path.join(tmpdir(), "omega-r7-help-"));
afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

/** A valid value for every value-taking DEPLOY_FLAGS name (aliases included); the test below fails when a new one has none. */
const SAMPLE: Readonly<Record<string, string>> = {
  "--image-uri": `registry.example/omega@sha256:${"a".repeat(64)}`, "--image-credential": "REGISTRY", "--project": ".", "-p": ".",
  "--control-plane": "https://control.example/omega", "--profile-only": "work", "--region": "eu", "--target": "staging", "--token-file": "token",
  "--name": "ux", "--env-name": "staging", "--env": "LOG_LEVEL=debug", "--env-file": "fake.env", "--secret": "API_KEY", "--port": "8123", "--prefix": "omega-ux",
  "--runtime-image": "omega-serve-runtime:local", "--base-image": "node:22-bookworm-slim", "--out": "out.tgz", "--timeout": "30",
  "--drain-timeout": "10", "--run-store": "sqlite", "--keep-images": "7", "--memory": "1g", "--cpus": "1", "--start": "2026-01-01T00:00:00Z",
  "--end": "2026-01-01T01:00:00Z", "--metrics": "cpu_usage", "--samples": "2", "--revision": "2", "--idempotency-key": "key-1", "--after": "1",
  "--tail": "5", "--since": "5m", "--grep": "text", "--osv-url": "https://osv.example", "--severity": "HIGH", "--org": "org-1",
  "--workspace": "ws-1", "--min": "1", "--max": "2", "--size": "small", "--replicas": "1", "--limit": "5", "--id": "dep-1", "--cursor": "c1",
  "--release-command": "true", "--release-timeout": "60", "--install-command": "npm ci", "--build-command": "npm run build",
  "--reason": "maintenance", "--allow-secret-file": "fixtures/sample.txt"
};

interface Command {
  readonly label: string;
  /** The words before --help that select the page. */
  readonly help: readonly string[];
  /** A valid argv of the command; each probed flag is appended to it. */
  readonly base: readonly string[];
  /** The page from the new module. */
  readonly page: (module: typeof import("./deploy-command-help.js")) => string;
}

const COMMANDS: readonly Command[] = [
  { label: "deploy --local-docker", help: ["--local-docker"], base: ["--local-docker", "--name", "ux"], page: (m) => m.localDeployHelp() },
  { label: "env set", help: ["env", "set"], base: ["env", "set", "--local-docker", "--name", "ux", "FEATURE=on"], page: (m) => m.envSetHelp() },
  { label: "env unset", help: ["env", "unset"], base: ["env", "unset", "--local-docker", "--name", "ux", "FEATURE"], page: (m) => m.envUnsetHelp() },
  { label: "scale", help: ["scale"], base: ["scale", "--local-docker", "--name", "ux", "--memory", "512m"], page: (m) => m.scaleHelp() },
  // The positional revision is the --revision sample: --revision must agree with it.
  { label: "rollback", help: ["rollback"], base: ["rollback", "2", "--local-docker", "--name", "ux"], page: (m) => m.rollbackHelp() },
  { label: "teardown", help: ["teardown"], base: ["teardown", "--local-docker", "--name", "ux"], page: (m) => m.teardownHelp() }
];

/**
 * Flags whose acceptance depends on what else is given, each probed with the argv that makes it valid:
 * - --release-timeout alone needs a recorded release command (none is recorded in an empty folder), so it is probed
 *   together with --release-command, as a first deploy gives it.
 * - scale --replicas takes only 1, and only without --memory/--cpus (it changes nothing), so it is probed alone.
 */
const CONTEXT: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "deploy --local-docker": { "--release-timeout": ["--local-docker", "--name", "ux", "--release-command", "true", "--release-timeout", "60"] },
  scale: { "--replicas": ["scale", "--local-docker", "--name", "ux", "--replicas", "1"] }
};

function argvWith(command: Command, flag: string): string[] {
  const special = CONTEXT[command.label]?.[flag];
  if (special !== undefined) return [...special];
  const row = DEPLOY_FLAGS.find((item) => item.names.includes(flag));
  return [...command.base, flag, ...(row?.value === undefined ? [] : [SAMPLE[flag]!])];
}

function accepts(command: Command, flag: string): boolean {
  try { parseDeployArgs(argvWith(command, flag), cwd, {}); return true; } catch { return false; }
}

/** The flags a page lists: the names on each line under its "Flags" heading (round 8: the only list a page has). */
function pageFlags(page: string): { readonly listed: string[] } {
  const lines = page.split("\n");
  const start = lines.findIndex((line) => /^Flags\b.*:$/u.test(line));
  const listed: string[] = [];
  if (start >= 0) {
    for (const line of lines.slice(start + 1)) {
      if (/^ {31}\S/u.test(line)) continue;
      if (!line.startsWith("  -")) break;
      const names = line.trim().split(/\s{2,}/u)[0]!;
      for (const part of names.split(", ")) listed.push(part.split(" ")[0]!);
    }
  }
  return { listed };
}

async function printed(args: readonly string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const run = capture();
  const code = await deployCommand(args, run.io);
  return { code, out: run.out, err: run.err };
}

describe("S15 every value-taking deploy flag has a sample value", () => {
  it("SAMPLE covers each DEPLOY_FLAGS name that takes a value, so a new flag breaks the parity test until it is probed", () => {
    for (const row of DEPLOY_FLAGS) if (row.value !== undefined) for (const name of row.names) expect(SAMPLE[name], name).toBeDefined();
  });
});

describe.each(COMMANDS)("S15 omega deploy $label --help", (command) => {
  it("prints the command's own page through deployCommand (--help and -h), exit 0, nothing on stderr", async () => {
    const page = command.page(await pages());
    for (const flag of ["--help", "-h"]) {
      const run = await printed([...command.help, flag]);
      expect(run.code).toBe(0);
      expect(run.err).toEqual([]);
      expect(run.out).toEqual([page]);
    }
    // With the command's own arguments before --help, too.
    expect((await printed([...command.base, "--help"])).out).toEqual([page]);
  });

  it("(a) every flag the page lists is accepted by parseDeployArgs for that command", async () => {
    const page = (await printed([...command.help, "--help"])).out.join("\n");
    const { listed } = pageFlags(page);
    expect(listed.length).toBeGreaterThan(0);
    expect(page).not.toContain("Also accepted");
    for (const flag of listed) {
      expect(DEPLOY_FLAGS.some((row) => row.names.includes(flag)), `${flag} is a deploy flag`).toBe(true);
      expect(accepts(command, flag), `${command.label} accepts ${flag}`).toBe(true);
    }
    expect(new Set(listed).size, "a flag is listed once").toBe(listed.length);
  });

  it("(b) every DEPLOY_FLAGS name parseDeployArgs accepts for that command is on the page", async () => {
    const shown = new Set(pageFlags((await printed([...command.help, "--help"])).out.join("\n")).listed);
    for (const row of DEPLOY_FLAGS) for (const name of row.names) {
      if (name === "--allow-secret-file" && command.label !== "deploy --local-docker") continue; // nothing else bundles (r6 ignores it too)
      if (accepts(command, name)) expect(shown.has(name), `${command.label}: ${name}`).toBe(true);
    }
  });

  it("has a usage line, says what it does, has an example, points at the remote forms, and keeps every line within 100 columns", async () => {
    const page = command.page(await pages());
    const lines = page.split("\n");
    expect(lines[0]).toBe("Usage:");
    expect(lines[1]).toMatch(/^ {2}omega deploy /u);
    expect(lines.some((line) => /^Examples?\b.*:$/u.test(line))).toBe(true);
    expect(page).toContain("omega deploy --help --all");
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(100);
  });
});

describe("S15 help routing that stays", () => {
  it("plain --help is the short page; --help --all is the full reference, also after a command; env --help and env list --help keep the env page", async () => {
    expect((await printed(["--help"])).out).toEqual([deployShortHelp()]);
    for (const args of [["--help", "--all"], ["scale", "--help", "--all"], ["rollback", "-h", "--full"], ["teardown", "--help", "--internal"], ["status", "--help"]]) {
      // The full page opens with its two-line index (deploy-help-index.test.ts); a subcommand's plain --help stays the reference.
      expect((await printed(args)).out, args.join(" ")).toEqual([wantsFullDeployHelp(args) ? withDeployHelpIndex(deployHelp()) : deployHelp()]);
    }
    for (const args of [["env", "--help"], ["env", "list", "--help"]]) expect((await printed(args)).out, args.join(" ")).toEqual([deployEnvHelp()]);
    // Round 11: pull is a control-plane verb, so its help is the control-plane env page.
    expect((await printed(["env", "pull", "-h"])).out).toEqual([deployEnvHelp(["env", "pull", "-h"])]);
  });

  it("env set --help and env unset --help print no env list or env pull lines", async () => {
    for (const verb of ["set", "unset"]) {
      const text = (await printed(["env", verb, "--help"])).out.join("\n");
      expect(text).not.toMatch(/env (list|pull)/u);
      expect(text).toContain(`omega deploy env ${verb} --local-docker`);
    }
  });
});

describe("S15 --timeout and --release-timeout", () => {
  const flagHelp = (name: string) => DEPLOY_FLAGS.find((row) => row.names[0] === name)!.help;
  const pageLine = (page: string, flag: string) => page.split("\n").find((line) => line.startsWith(`  ${flag} `)) ?? "";

  it("the full reference says --timeout is the /health wait and not the release command's limit, and --release-timeout the reverse", () => {
    expect(flagHelp("--timeout")).toMatch(/\/health/u);
    expect(flagHelp("--timeout")).toMatch(/not the release command's limit/u);
    expect(flagHelp("--timeout")).toContain("--release-timeout");
    expect(flagHelp("--release-timeout")).toMatch(/the release command's limit/u);
    expect(flagHelp("--release-timeout")).toContain("1 to 3600; default 300");
    expect(flagHelp("--release-timeout")).toMatch(/not the \/health wait/u);
    expect(flagHelp("--release-timeout")).toContain("--timeout");
  });

  it("the local deploy page says the same on each flag's line", async () => {
    const page = (await pages()).localDeployHelp();
    expect(pageLine(page, "--timeout")).toMatch(/\/health \(default 120\).*not the release command's limit/u);
    expect(pageLine(page, "--release-timeout")).toMatch(/release command's limit \(1\.\.3600, default 300\).*not the \/health wait/u);
  });

  it("env set takes --timeout for /health and says the release command keeps its recorded limit (--release-timeout is a deploy flag)", async () => {
    const page = (await pages()).envSetHelp();
    expect(pageLine(page, "--timeout")).toMatch(/\/health \(default 120\)/u);
    expect(page).toContain("The release command keeps its recorded limit: --release-timeout is a deploy flag");
    // As the parser has it: env set takes --timeout and refuses --release-timeout.
    expect(() => parseDeployArgs(["env", "set", "--local-docker", "--name", "ux", "A=1", "--timeout", "30"], cwd, {})).not.toThrow();
    expect(() => parseDeployArgs(["env", "set", "--local-docker", "--name", "ux", "A=1", "--release-timeout", "30"], cwd, {})).toThrow(/--release-timeout is for omega deploy --local-docker/u);
    expect(pageFlags(page).listed).not.toContain("--release-timeout");
  });
});

describe("S15 the short omega deploy --help", () => {
  it("lists scale under Manage, --reset-settings, and where each command's flags are", () => {
    const lines = deployShortHelp().split("\n");
    expect(lines.find((line) => line.startsWith("Manage: "))).toMatch(/· scale ·/u);
    expect(deployShortHelp()).toContain("--reset-settings");
    expect(lines).toContain("Each command's flags: omega deploy --local-docker|env set|env unset|scale|rollback|teardown --help");
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(120);
  });
});
