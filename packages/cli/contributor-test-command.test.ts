import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configDefaults } from "vitest/config";
import keylessConfig from "./vitest.config.js";
import liveConfig from "./vitest.live.config.js";
import { quarantinedGlobs } from "../../scripts/lib/test-quarantine.mjs";

const workspace = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const cli = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// Exercise the actual root shell command with a stand-in package manager. No
// nested tests/builds are started, and a failed group must never hide another one.
// The demos (`pnpm test:demos`) run last, only once main, hub and cli all pass; then
// their exit status is the command's.
function runContributorCommand(failedGroup: string) {
  const stub = `pnpm() {
    case "$*" in
      *--filter=!@omega/cli*) group=main ;;
      *"--filter @omega/hub"*) group=hub ;;
      *"--filter @omega/cli"*) group=cli ;;
      test:demos) group=demos ;;
      *) return 99 ;;
    esac
    printf 'GROUP %s\\n' "$group"
    printf '<%s>' "$@"
    printf '\\n'
    if [ "$group" = "$FAIL_GROUP" ]; then return 7; fi
    return 0
  }`;
  return spawnSync("sh", ["-c", `${stub}\n${workspace.scripts.test}`], {
    encoding: "utf8",
    env: { ...process.env, FAIL_GROUP: failedGroup },
    timeout: 10_000,
  });
}

describe("the contributor test command", () => {
  it.each(["", "main", "hub", "cli", "demos"])("runs every group and preserves the failure of %j", (failedGroup) => {
    const result = runContributorCommand(failedGroup);
    const workspaceGroupFailed = failedGroup !== "" && failedGroup !== "demos";
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(workspaceGroupFailed ? 1 : failedGroup === "demos" ? 7 : 0);
    expect(result.stdout.match(/^GROUP \w+/gm)).toEqual(
      workspaceGroupFailed ? ["GROUP main", "GROUP hub", "GROUP cli"] : ["GROUP main", "GROUP hub", "GROUP cli", "GROUP demos"]
    );
    if (!workspaceGroupFailed) expect(result.stdout.split("\n")[7]).toBe("<test:demos>");
    const main = result.stdout.split("\n")[1]!;
    expect(main).toContain("<--filter=!@omega/cli>");
    expect(main).toContain("<--filter=!@omega/hub>");
    expect(main).toContain("<--no-bail>");
    expect(main).toContain("<--exclude><**/*.live.test.ts>");
    // @omega/hub runs node:test, not Vitest, so it must not receive Vitest flags.
    expect(result.stdout.split("\n")[3]).toBe("<--filter><@omega/hub><test>");
  });

  it("excludes live files by default without losing Vitest's built-in exclusions", () => {
    // Then the files test/quarantine.json lists for the CLI (scripts/lib/test-quarantine.mjs).
    expect(keylessConfig.test?.exclude).toEqual([...configDefaults.exclude, "**/*.live.test.ts", ...quarantinedGlobs(fileURLToPath(new URL(".", import.meta.url)))]);
    expect(existsSync(fileURLToPath(new URL("./src/society/liveproof.test.ts", import.meta.url)))).toBe(false);
    expect(existsSync(fileURLToPath(new URL("./src/society/liveproof.live.test.ts", import.meta.url)))).toBe(true);
  });

  function runShard(file: string, shard: string) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:VITEST|TINYPOOL)/.test(name)));
    const vitest = fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url));
    return spawnSync(process.execPath, [vitest, "run", file, `--shard=${shard}`, "--reporter=json"], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      encoding: "utf8",
      env,
      timeout: 60_000,
    });
  }

  it("runs a one-at-a-time file in exactly one of more shards than there are such files", () => {
    const passed = ["1/6", "6/6"].map((shard) => {
      const result = runShard("src/chat/tui/components/ApiKeyOverlay.test.tsx", shard);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))).numPassedTests as number;
    });
    expect(passed[0]).toBeGreaterThan(0);
    expect(passed[1]).toBe(0);
  }, 130_000);

  it("fails every shard when the file filter matches nothing", () => {
    for (const shard of ["1/6", "6/6"]) expect(runShard("src/no-such-file.test.ts", shard).status).toBe(1);
  }, 130_000);

  it("retains explicit live discovery and the existing keyless setup guards", () => {
    expect(cli.scripts["test:live"]).toBe("vitest run --config vitest.live.config.ts");
    expect(liveConfig.test?.include).toEqual(["src/**/*.live.test.ts"]);
    expect(liveConfig.test?.exclude).toEqual([...configDefaults.exclude]);
    expect(liveConfig.test?.setupFiles).toEqual(keylessConfig.test?.setupFiles);
    const proof = readFileSync(new URL("./src/society/liveproof.live.test.ts", import.meta.url), "utf8");
    expect(proof).toContain('process.env.OMEGA_LIVE_PROOF === "1"');
    expect(proof).toContain("describe.skipIf(!RUN)");
  });
});
