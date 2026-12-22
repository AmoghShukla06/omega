import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Desktop UX round 11: the first-run package build. `pnpm build:computer-use` calls a script that prints a heartbeat
 * while pnpm builds, keeps pnpm's output in a private temporary log, and the install docs name the next command.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const script = path.join(root, "scripts", "build-computer-use.sh");
const BANNED = /\b(never|until|yet|always|hosted)\b|coming soon/iu;
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-r11-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function stubPnpm(body: string): string {
  const bin = mkdtempSync(path.join(scratch, "bin-"));
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\n${body}\n`);
  chmodSync(path.join(bin, "pnpm"), 0o755);
  return bin;
}

function run(bin: string, extra: Record<string, string> = {}) {
  counter += 1;
  const tmp = mkdtempSync(path.join(scratch, `tmp${counter}-`));
  const result = spawnSync("sh", [script], {
    cwd: scratch,
    encoding: "utf8",
    env: { ...process.env, ...extra, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  return { ...result, tmp, logs: readdirSync(tmp).map((name) => path.join(tmp, name)) };
}

describe("desktop UX round 11 item 1: a build heartbeat", () => {
  it("package.json calls the script file", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:computer-use"]).toBe("sh scripts/build-computer-use.sh");
    expect(existsSync(script)).toBe(true);
    expect(read("scripts/build-computer-use.sh").split("\n")[0]).toBe("#!/bin/sh");
  });

  it("a slow success prints the first line, at least two heartbeats and the Built line, and exits 0", () => {
    const bin = stubPnpm("sleep 3.5\necho pnpm-noise");
    const result = run(bin, { OMEGA_BUILD_HEARTBEAT_SECONDS: "1" });
    expect(result.status).toBe(0);
    const all = `${result.stdout}${result.stderr}`;
    expect(all).toContain("Building the computer-use provider and what it depends on (about a minute on first build)");
    expect(all.match(/Still building the computer-use provider \(\d+ s\)/gu)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(all).toContain("Built. Next: sh docker/computer-use/build.sh");
    expect(all).not.toContain("pnpm-noise");
    expect(result.stdout.trimEnd().split("\n").pop()).toBe("Built. Next: sh docker/computer-use/build.sh");
  });

  it("a failure prints the last 40 log lines, the log path and exits 1", () => {
    const bin = stubPnpm("i=1\nwhile [ $i -le 60 ]; do echo \"line $i\"; i=$((i+1)); done\nexit 3");
    const result = run(bin);
    expect(result.status).toBe(1);
    const all = `${result.stdout}${result.stderr}`;
    expect(all).toContain("line 60");
    expect(all).toContain("line 21");
    expect(all).not.toContain("line 20\n");
    expect(all).not.toContain("Built. Next");
    expect(result.logs).toHaveLength(1);
    expect(all).toContain(`Build failed; the full log is ${result.logs[0]}`);
  });

  it("the script still refuses --silent and --reporter", () => {
    expect(read("scripts/build-computer-use.sh")).not.toMatch(/--silent|--reporter/u);
  });
});

describe("desktop UX round 11 item 2: a private log file", () => {
  it("two failing runs use different log paths, the kept log has mode 600", () => {
    const bin = stubPnpm("echo boom\nexit 1");
    const a = run(bin);
    const b = run(bin);
    expect(a.logs).toHaveLength(1);
    expect(b.logs).toHaveLength(1);
    expect(path.basename(a.logs[0] ?? "")).toMatch(/^omega-build-computer-use\.[A-Za-z0-9]{6}$/u);
    expect(a.logs[0]).not.toBe(b.logs[0]);
    expect((statSync(a.logs[0] ?? "").mode & 0o777).toString(8)).toBe("600");
  });

  it("a success removes the log", () => {
    const bin = stubPnpm("echo fine");
    const result = run(bin);
    expect(result.status).toBe(0);
    expect(result.logs).toEqual([]);
  });

  it("the script creates the log with mktemp and no fixed name", () => {
    const text = read("scripts/build-computer-use.sh");
    expect(text).toContain('mktemp "${TMPDIR:-/tmp}/omega-build-computer-use.XXXXXX"');
    expect(text).not.toMatch(/omega-build-computer-use\.log/u);
  });
});

describe("desktop UX round 11 item 3: a Next line after install", () => {
  const docs = read("docs/public-docs/integrations/tools/computer-use-options.md");
  const start = docs.indexOf("## A desktop over the machine-exec provider");
  const section = docs.slice(start, docs.indexOf("\n## ", start + 10) === -1 ? undefined : docs.indexOf("\n## ", start + 10));

  it("names pnpm build:computer-use right after the install block and keeps the esbuild sentence", () => {
    const afterInstall = section.slice(section.indexOf("```bash\npnpm install\n```"));
    const paragraphs = afterInstall.split("\n\n");
    expect(paragraphs[1]).toContain("Nothing to do: esbuild ships a prebuilt binary");
    expect(paragraphs[1]).toMatch(/next command is `pnpm -s build:computer-use`/u);
    expect(paragraphs[1]).not.toMatch(BANNED);
  });

  it("describes the heartbeat and the temporary log file", () => {
    expect(section).toContain("Still building the computer-use provider (10 s)");
    expect(section).toContain("OMEGA_BUILD_HEARTBEAT_SECONDS");
    expect(section).toMatch(/temporary log file/u);
    expect(section).not.toContain("omega-build-computer-use.log");
  });
});
