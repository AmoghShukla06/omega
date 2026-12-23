import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commandOwnsProcess } from "../../bin-process.js";
import { chatCommand } from "../../chat-command.js";
import { CHAT_TUI_BOOL_FLAGS, CHAT_TUI_VALUE_FLAGS } from "../../chat-command/tui-routing.js";
import {
  FAST_BOOT_ALLOWED_BOOL_FLAGS,
  FAST_BOOT_ALLOWED_VALUE_FLAGS,
  hasOnlyFastBootAllowedArgs,
  startupFailureText,
  tryRunFastChatTui,
} from "./fast-boot.js";
import { formatTuiStartupException } from "./turn-error-copy.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("fast-boot strict flag allowlist and chatCommand parity", () => {
  it("steps aside to chatCommand for every pre-launch refusal and non-allowlisted flag", async () => {
    const home = makeTempDir("omega-fb-home-");
    const workspace = makeTempDir("omega-fb-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    delete env["OMEGA_MANAGED_SETTINGS_PATH"];
    delete env["OMEGA_MANAGED_POLICY_CACHE_PATH"];

    const mustStepAside: readonly (readonly string[])[] = [
      ["--worktree", "qa-wt"],
      ["--worktree=qa-wt"],
      ["--worktree"],
      ["--max-budget-usd", "abc"],
      ["--max-budget-usd", "0"],
      ["--max-budget-usd", "5"],
      ["--max-budget-usd=abc"],
      ["--backend", "nosuchvendor"],
      ["--backend=nosuchvendor"],
      ["--backend"],
      ["--model"],
      ["--workspace"],
      ["--input-format", "bogus"],
      ["--output-schema", "missing.json"],
      ["--verify-tree", "invalid"],
      ["--verify-gate", "invalid"],
      ["--spend-default-ceiling", "5"],
      ["--spend-max-tokens", "100"],
      ["--spend-max-usd", "1"],
      ["--spend-warn"],
      ["--provider", "openai"],
      ["--moodel", "gpt-5"],
      ["--continue"],
      ["--session", "sess-1"],
      ["--permission-profile", "strict"],
      ["--trust-directory", "trusted"],
      ["--full-access"],
      ["--yolo"],
      ["--dangerously-allow-all-tools"],
      ["--sandbox-network", "off"],
      ["--sandbox-egress-allowlist", "example.com"],
      ["--org", "acme"],
      ["--workspace-remote"],
      ["--workspace-server", "http://127.0.0.1:9999"],
      ["--user", "alice"],
      ["--classic"],
      ["--no-tui"],
      ["--json"],
      ["--events"],
      ["--help"],
      ["-h"],
      ["hello"],
      ["--", "--demo"],
    ];

    for (const args of mustStepAside) {
      let painted = false;
      let owned = false;
      let noticed = false;
      const handled = await tryRunFastChatTui([...args, "--workspace", workspace], {
        env,
        stdinIsTty: true,
        markOwnsProcess: () => {
          owned = true;
        },
        startUpdateNotice: () => {
          noticed = true;
        },
        renderBoot: async () => {
          painted = true;
          return 0;
        },
      });
      expect(handled, `expected step-aside for: ${args.join(" ")}`).toBe(false);
      expect(painted, `must not paint for: ${args.join(" ")}`).toBe(false);
      expect(owned, `must not mark process owned on step-aside: ${args.join(" ")}`).toBe(false);
      expect(noticed, `must not start update notice on step-aside: ${args.join(" ")}`).toBe(false);
    }
  });

  it("accounts for every flag in CHAT_TUI_VALUE_FLAGS and CHAT_TUI_BOOL_FLAGS", async () => {
    const home = makeTempDir("omega-fb-all-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    delete env["OMEGA_MANAGED_SETTINGS_PATH"];
    delete env["OMEGA_MANAGED_POLICY_CACHE_PATH"];

    for (const flag of CHAT_TUI_VALUE_FLAGS) {
      if (FAST_BOOT_ALLOWED_VALUE_FLAGS.has(flag)) continue;
      expect(hasOnlyFastBootAllowedArgs([flag, "val"]), flag).toBe(false);
      const handled = await tryRunFastChatTui([flag, "val"], {
        env,
        stdinIsTty: true,
        renderBoot: async () => 0,
      });
      expect(handled, `non-allowlisted value flag must step aside: ${flag}`).toBe(false);
    }

    for (const flag of CHAT_TUI_BOOL_FLAGS) {
      if (FAST_BOOT_ALLOWED_BOOL_FLAGS.has(flag)) continue;
      expect(hasOnlyFastBootAllowedArgs([flag]), flag).toBe(false);
      const handled = await tryRunFastChatTui([flag], {
        env,
        stdinIsTty: true,
        renderBoot: async () => 0,
      });
      expect(handled, `non-allowlisted bool flag must step aside: ${flag}`).toBe(false);
    }
  });

  it("steps aside when saved user or project config specifies an unknown backend, or when managed settings apply", async () => {
    const home = makeTempDir("omega-fb-cfg-home-");
    const omegaHome = path.join(home, ".omega");
    mkdirSync(omegaHome, { recursive: true });
    writeFileSync(
      path.join(omegaHome, "config.json"),
      JSON.stringify({ backend: "nosuchvendor" }),
      "utf8",
    );
    const workspace = makeTempDir("omega-fb-cfg-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: omegaHome };
    delete env["OMEGA_MANAGED_SETTINGS_PATH"];
    delete env["OMEGA_MANAGED_POLICY_CACHE_PATH"];

    const handledUserCfg = await tryRunFastChatTui(["--workspace", workspace], {
      env,
      stdinIsTty: true,
      renderBoot: async () => 0,
    });
    expect(handledUserCfg).toBe(false);

    // Clear user config and place an unknown backend in project .omega/chat.config.json.
    writeFileSync(path.join(omegaHome, "config.json"), JSON.stringify({}), "utf8");
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".omega", "chat.config.json"),
      JSON.stringify({ backend: "nosuchprojectvendor" }),
      "utf8",
    );
    const handledProjectCfg = await tryRunFastChatTui(["--workspace", workspace], {
      env,
      stdinIsTty: true,
      renderBoot: async () => 0,
    });
    expect(handledProjectCfg).toBe(false);

    // Managed settings step aside before painting even for bare `--demo`.
    const handledManaged = await tryRunFastChatTui(["--demo"], {
      env: { ...env, OMEGA_MANAGED_SETTINGS_PATH: path.join(home, "managed.json") },
      stdinIsTty: true,
      renderBoot: async () => 0,
    });
    expect(handledManaged).toBe(false);
  });

  it("claims process ownership via markBinOwnsProcess and starts the update notice on allowlisted fast-boot launches", async () => {
    const home = makeTempDir("omega-fb-ok-home-");
    const workspace = makeTempDir("omega-fb-ok-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    delete env["OMEGA_MANAGED_SETTINGS_PATH"];
    delete env["OMEGA_MANAGED_POLICY_CACHE_PATH"];

    const notices: Array<{ args: readonly string[]; workspaceRoot: string }> = [];
    const launches: Array<readonly string[]> = [];

    for (const args of [
      ["--workspace", workspace],
      ["--demo", "--fullscreen", "--plain", "--no-onboarding", "--workspace", workspace],
      ["--backend", "openai", "--model", "gpt-5", "--workspace", workspace],
      ["--model", "openai:gpt-5", "--workspace", workspace],
    ]) {
      const handled = await tryRunFastChatTui(args, {
        env,
        stdinIsTty: true,
        startUpdateNotice: (expandedArgs, ws) => {
          notices.push({ args: expandedArgs, workspaceRoot: ws });
        },
        renderBoot: async (expandedArgs) => {
          launches.push(expandedArgs);
          return 0;
        },
      });
      expect(handled, args.join(" ")).toBe(true);
    }

    expect(commandOwnsProcess()).toBe(true);
    expect(notices).toHaveLength(4);
    expect(notices[0]?.workspaceRoot).toBe(path.resolve(workspace));
    expect(launches[3]).toContain("--backend");
    expect(launches[3]).toContain("openai");
  });

  it("refuses invalid --max-budget-usd and unknown --backend with exit 2 once fast-boot steps aside to chatCommand", async () => {
    const home = makeTempDir("omega-fb-refuse-home-");
    const workspace = makeTempDir("omega-fb-refuse-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_NO_UPDATE_CHECK: "1",
    };
    const outChunks: string[] = [];
    const io = {
      env,
      workspace,
      stdin: (async function* () {})(),
      stdout: {
        write(chunk: string): boolean {
          outChunks.push(chunk);
          return true;
        },
      },
    };

    expect(await chatCommand(["--max-budget-usd", "abc"], io)).toBe(2);
    expect(await chatCommand(["--backend", "nosuchvendor"], io)).toBe(2);
    expect(outChunks.join("")).toContain("it has no backend");
  });
});

describe("startupFailureText", () => {
  it("says what turn-error-copy says about the failure", async () => {
    const error = new Error("EACCES: permission denied, open 'config.json'");
    expect(await startupFailureText(error)).toBe(formatTuiStartupException(error));
  });

  it("still answers when omega's own files cannot be loaded, with the error's code and none of its text", async () => {
    const missing = Object.assign(new Error("Cannot find module '/home/user/omega/dist/core.js'"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    const cannotLoad = async (): Promise<never> => {
      throw missing;
    };
    const text = await startupFailureText(missing, cannotLoad);
    expect(text).toContain("could not load its own files");
    expect(text).toContain("details: ERR_MODULE_NOT_FOUND");
    expect(text).toContain("[TUI-STARTUP-002]");
    expect(text).not.toContain("/home/user");
    for (const other of ["a string", undefined, { code: "not a code /home/user" }]) {
      expect(await startupFailureText(other, cannotLoad)).not.toContain("details:");
    }
  });
});
