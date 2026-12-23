import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWorktreeSetupEnv, setupCreatedWorktree } from "./worktree-setup.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const value = mkdtempSync(path.join(os.tmpdir(), "omega-worktree-setup-"));
  roots.push(value);
  return value;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function project(): { readonly source: string; readonly worktree: string } {
  const source = root();
  const worktree = path.join(root(), "worktree");
  git(source, "init", "-q");
  git(source, "config", "user.email", "fixture@example.invalid");
  git(source, "config", "user.name", "Fixture");
  writeFileSync(path.join(source, "README.md"), "hello\n");
  writeFileSync(path.join(source, ".gitignore"), ".env.local\nnode_modules/\n");
  writeFileSync(path.join(source, ".env.local"), "PORT=3000\n");
  writeFileSync(path.join(source, "package.json"), "{}\n");
  mkdirSync(path.join(source, "node_modules"));
  writeFileSync(path.join(source, "node_modules", "ready"), "yes\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "fixture");
  git(source, "worktree", "add", "-q", "-b", "test-worktree", worktree);
  return { source, worktree };
}

describe("worktree setup", () => {
  it("keeps npm's own credential settings from the setup command", () => {
    const env = buildWorktreeSetupEnv(
      {
        PATH: "/usr/bin",
        npm_config_registry: "https://registry.example/",
        npm_config_cache: "/tmp/npm-cache",
        npm_config__auth: "dXNlcjpwYXNz",
        npm_config__password: "cGFzcw==",
        "npm_config_//registry.example/:_auth": "dXNlcjpwYXNz",
        "npm_config_//registry.example/:username": "user",
        npm_config_key: "-----BEGIN PRIVATE KEY-----",
        npm_config_otp: "123456",
        npm_config_https_proxy: "http://user:pass@proxy.example:3128",
      },
      "/tmp/workspace",
    );
    expect(Object.keys(env).sort()).toEqual([
      "OMEGA_WORKSPACE_ROOT",
      "PATH",
      "npm_config_cache",
      "npm_config_registry",
    ]);
  });

  it("runs the setup command without the host's provider credentials", async () => {
    const { source, worktree } = project();
    const marker = path.join(worktree, "env-marker");
    mkdirOmega(source);
    writeFileSync(
      path.join(source, ".omega", "worktree.json"),
      JSON.stringify({
        setup: [
          process.execPath,
          "-e",
          `require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ key: process.env.OPENAI_API_KEY ?? null, path: process.env.PATH ?? null }))`,
        ],
      }),
    );

    const result = await setupCreatedWorktree({
      sourceRoot: source,
      worktreeRoot: worktree,
      branch: "test-worktree",
      created: true,
      trusted: true,
      env: { ...process.env, OPENAI_API_KEY: "sk-sentinel-should-not-leak" },
    });

    expect(result).toMatchObject({ ok: true, setupRan: true });
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
      key: null,
      path: process.env.PATH ?? null,
    });
  });

  it("runs the setup command without Omega's own tokens or unlisted host variables", async () => {
    const { source, worktree } = project();
    const marker = path.join(worktree, "omega-env-marker");
    mkdirOmega(source);
    writeFileSync(
      path.join(source, ".omega", "worktree.json"),
      JSON.stringify({
        setup: `printf '%s|%s|%s|%s|%s|%s|%s|%s' "$OMEGA_MODEL_API_KEY" "$OMEGA_ACCOUNT_TOKEN" "$OMEGA_RUNS_TOKEN" "$OMEGA_CONTROL_PLANE_TOKEN" "$OMEGA_HUB_TOKEN" "$OMEGA_CODE_WORKER_OAUTH_TOKEN" "$UNLISTED_HOST_VALUE" "$npm_config_registry" > omega-env-marker`,
      }),
    );

    const result = await setupCreatedWorktree({
      sourceRoot: source,
      worktreeRoot: worktree,
      branch: "test-worktree",
      created: true,
      trusted: true,
      env: {
        ...process.env,
        OMEGA_MODEL_API_KEY: "omega-model-key-sentinel",
        OMEGA_ACCOUNT_TOKEN: "omega-account-token-sentinel",
        OMEGA_RUNS_TOKEN: "omega-runs-token-sentinel",
        OMEGA_CONTROL_PLANE_TOKEN: "omega-control-plane-sentinel",
        OMEGA_HUB_TOKEN: "omega-hub-token-sentinel",
        OMEGA_CODE_WORKER_OAUTH_TOKEN: "omega-oauth-token-sentinel",
        UNLISTED_HOST_VALUE: "unlisted-sentinel",
        npm_config_registry: "https://registry.example.invalid/",
      },
    });

    expect(result).toMatchObject({ ok: true, setupRan: true });
    expect(readFileSync(marker, "utf8")).toBe("|||||||https://registry.example.invalid/");
  });

  it("copies and links configured project files and runs the setup command", async () => {
    const { source, worktree } = project();
    const marker = path.join(worktree, "setup-marker");
    writeFileSync(path.join(source, ".omega-worktree.json"), "ignored\n");
    mkdirOmega(source);
    writeFileSync(
      path.join(source, ".omega", "worktree.json"),
      JSON.stringify({
        copy: [".env*"],
        link: ["node_modules"],
        setup: [
          process.execPath,
          "-e",
          `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ready\\n')`,
        ],
      }),
    );

    const result = await setupCreatedWorktree({
      sourceRoot: source,
      worktreeRoot: worktree,
      branch: "test-worktree",
      created: true,
      trusted: true,
    });

    expect(result).toMatchObject({
      ok: true,
      copied: [".env.local"],
      linked: ["node_modules"],
      setupRan: true,
      skipped: false,
    });
    expect(readFileSync(path.join(worktree, ".env.local"), "utf8")).toBe("PORT=3000\n");
    expect(lstatSync(path.join(worktree, "node_modules")).isSymbolicLink()).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("ready\n");
  });

  it("fires the WorktreeCreate lifecycle hook with worktree identity", async () => {
    const { source, worktree } = project();
    mkdirOmega(source);
    const marker = path.join(worktree, "hook-marker");
    writeFileSync(
      path.join(source, ".omega", "hooks.json"),
      JSON.stringify({
        WorktreeCreate: [
          {
            matcher: "test-worktree",
            command: [
              process.execPath,
              "-e",
              `const fs=require('fs'); const input=JSON.parse(fs.readFileSync(0, 'utf8')); fs.writeFileSync(${JSON.stringify(marker)}, input.worktreeBranch + ':' + input.worktreeCreated);`,
            ],
          },
        ],
      }),
    );

    const result = await setupCreatedWorktree({
      sourceRoot: source,
      worktreeRoot: worktree,
      branch: "test-worktree",
      created: true,
      trusted: true,
    });

    expect(result).toMatchObject({ ok: true, hookRan: true });
    expect(readFileSync(marker, "utf8")).toBe("test-worktree:true");
  });

  it("reports setup failures and does not run hooks after a failed setup command", async () => {
    const { source, worktree } = project();
    mkdirOmega(source);
    writeFileSync(
      path.join(source, ".omega", "worktree.json"),
      JSON.stringify({ setup: [process.execPath, "-e", "process.exit(7)"] }),
    );

    const result = await setupCreatedWorktree({
      sourceRoot: source,
      worktreeRoot: worktree,
      branch: "test-worktree",
      created: true,
      trusted: true,
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("setup command exited 7");
    expect(result.hookRan).toBe(false);
  });

  it("withholds project setup until the source workspace is trusted", async () => {
    const { source, worktree } = project();
    mkdirOmega(source);
    writeFileSync(
      path.join(source, ".omega", "worktree.json"),
      JSON.stringify({ copy: [".env*"] }),
    );

    const result = await setupCreatedWorktree({
      sourceRoot: source,
      worktreeRoot: worktree,
      branch: "test-worktree",
      created: true,
      trusted: false,
    });

    expect(result).toMatchObject({ ok: true, skipped: true, copied: [], hookRan: false });
    expect(existsSync(path.join(worktree, ".env.local"))).toBe(false);
  });
});

function mkdirOmega(source: string): void {
  mkdirSync(path.join(source, ".omega"), { recursive: true });
}
