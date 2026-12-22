// `omega help --all` keeps every command that needs a Future AGI account or a hosted service in its own
// labelled section, and each such family's `--help` begins with "(hosted)" and names what it needs. The in-process cases
// go through main() (cli-main); the bin cases start dist/index.js, whose fast path answers whoami, credits and subscribe.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PUBLIC_HELP_GROUPS } from "./help-public.js";
import { HOSTED_FAMILIES, HOSTED_HELP_TITLE, hostedDeployLine, hostedHelpBanner } from "./hosted-help.js";
import { main } from "./index.js";

async function capture(args: string[]): Promise<string> {
  let output = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    output += chunk.toString();
    return true;
  });
  const exitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await main(args);
  } finally {
    write.mockRestore();
    process.exitCode = exitCode;
  }
  return output;
}

/** `omega help --all` split into its sections: heading → lines. */
function sections(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of text.split("\n")) {
    const heading = /^(\S.*):$/u.exec(line);
    if (heading !== null) {
      current = [];
      out.set(heading[1]!, current);
    } else if (line.trim() === "") {
      current = undefined;
    } else {
      current?.push(line);
    }
  }
  return out;
}

const familyOf = (line: string): string | undefined => /^\s*omega ([a-z][a-z0-9-]*)/u.exec(line)?.[1];
const HOSTED = Object.keys(HOSTED_FAMILIES);

describe("omega help --all: hosted-only commands", () => {
  it("lists every hosted family and every control-plane-only deploy line only in the labelled hosted section", async () => {
    const byTitle = sections(await capture(["help", "--all"]));
    const hosted = byTitle.get(HOSTED_HELP_TITLE);
    expect(hosted, "the hosted section").toBeDefined();
    expect(hosted!.join("\n")).toContain("need a Future AGI account or a hosted service");
    for (const family of HOSTED) {
      expect(hosted!.some((line) => familyOf(line) === family), family).toBe(true);
    }
    expect(hosted!.some((line) => /^\s*omega deploy status --control-plane/u.test(line))).toBe(true);
    expect(hosted!.some((line) => /^\s*omega deploy target add/u.test(line))).toBe(true);
    const leaks: string[] = [];
    for (const [title, lines] of byTitle) {
      if (title === HOSTED_HELP_TITLE) continue;
      for (const line of lines) {
        const family = familyOf(line);
        if (family === undefined) continue;
        if (HOSTED.includes(family) || (family === "deploy" && hostedDeployLine(line))) leaks.push(`${title}: ${line.trim()}`);
      }
    }
    expect(leaks).toEqual([]);
    // The local and served-URL deploy forms stay with Studio, serving and deployment.
    const studio = byTitle.get("Studio, serving and deployment")!.join("\n");
    expect(studio).toContain("omega deploy (--local-docker | --control-plane <url> --token-file <path>)");
    expect(studio).toContain("omega deploy status --local-docker");
    expect(studio).toContain("omega deploy cron list (--control-plane <url> --token-file <path> --name <name> | --url <served url>");
  });

  it("keeps Getting started to commands that work without an account", async () => {
    const started = sections(await capture(["help", "--all"])).get("Getting started")!;
    const families = new Set(started.flatMap((line) => familyOf(line) ?? []));
    for (const family of ["whoami", "credits", "subscribe", "account"]) expect(families.has(family), family).toBe(false);
    const groups = PUBLIC_HELP_GROUPS.filter((group) => group.title !== HOSTED_HELP_TITLE);
    expect(groups.flatMap((group) => group.families.map((entry) => entry.family)).filter((family) => HOSTED.includes(family))).toEqual([]);
  });
});

describe("a hosted family's --help begins with (hosted)", () => {
  for (const family of HOSTED) {
    it(`omega ${family} --help`, async () => {
      const output = await capture([family, "--help"]);
      expect(output.startsWith(`(hosted) omega ${family} needs `)).toBe(true);
      expect(output.split("\n")[0]).toMatch(/Future AGI/u);
    });
  }

  it("an alias and a subcommand page carry it too; a local family does not", async () => {
    expect((await capture(["runtime-sessions", "--help"])).startsWith("(hosted) omega runtime-session needs ")).toBe(true);
    expect((await capture(["os", "status", "--help"])).startsWith("(hosted) omega os needs ")).toBe(true);
    expect(await capture(["memory", "--help"])).not.toContain("(hosted)");
    expect(hostedHelpBanner("chat")).toBeUndefined();
  }, 60_000);
});

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");

describe.skipIf(!existsSync(CLI))("the bin's fast path", () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-hosted-help-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  for (const family of ["whoami", "credits", "subscribe"]) {
    it(`omega ${family} --help begins with (hosted); --json output is left alone`, () => {
      const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, TMPDIR: home, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", FI_BASE_URL: "http://127.0.0.1:9" };
      const run = spawnSync(process.execPath, [CLI, family, "--help"], { encoding: "utf8", env, timeout: 60_000 });
      expect(run.status).toBe(0);
      expect(run.stdout.startsWith(`(hosted) omega ${family} needs a Future AGI account`)).toBe(true);
      expect(run.stdout).toContain(`Usage: omega ${family}`);
      const json = spawnSync(process.execPath, [CLI, family, "--help", "--json"], { encoding: "utf8", env, timeout: 60_000 });
      expect(json.stdout).not.toContain("(hosted)");
    });
  }
});
