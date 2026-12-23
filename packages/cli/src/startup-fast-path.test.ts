import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand, type AuthCommandIo } from "./auth-command.js";
import { OmegaConnectStore } from "./connect/store.js";
import { CONNECT_VENDORS, vendorApiKeyEnvNames } from "./connect/vendor-metadata.js";
import {
  FAST_VENDORS,
  canUseStartupFastPath,
  formatFastAuthStatus,
  inspectFastAuthStatus,
  isFastAuthStatusInvocation,
  isFastHelpInvocation,
  maskSecretPreview,
  redactFastPathText,
  renderFastTopLevelHelp,
  tryRunStartupFastPath
} from "./startup-fast-path.js";
import { CHAT_APP_PARTS } from "./chat/tui/load-app.js";

describe("startup-fast-path (zero-@omega/core helpers)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("imports zero @omega/core or cli-main modules", () => {
    const src = readFileSync(new URL("./startup-fast-path.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from\s+["']@omega\//);
    expect(src).not.toMatch(/from\s+["']\.\/cli-main/);
  });

  it("classifies --help, -h, help, empty argv, and auth status cleanly", () => {
    expect(isFastHelpInvocation([])).toBe(true);
    expect(isFastHelpInvocation(["--help"])).toBe(true);
    expect(isFastHelpInvocation(["-h"])).toBe(true);
    expect(isFastHelpInvocation(["help"])).toBe(true);
    expect(isFastHelpInvocation(["help", "--all"])).toBe(false);
    expect(isFastHelpInvocation(["chat", "--help"])).toBe(false);

    expect(isFastAuthStatusInvocation(["auth", "status"])).toBe(true);
    expect(isFastAuthStatusInvocation(["auth", "status", "--json"])).toBe(true);
    expect(isFastAuthStatusInvocation(["auth", "login"])).toBe(false);
    expect(isFastAuthStatusInvocation(["auth", "status", "--unknown"])).toBe(false);
  });

  it("stands down when NODE_OPTIONS, execArgv, or OMEGA_ALLOW_INTRINSIC_MUTATION is active", () => {
    expect(canUseStartupFastPath(["--help"], {}, [])).toBe(true);
    expect(canUseStartupFastPath(["--help"], { NODE_OPTIONS: "--inspect" }, [])).toBe(false);
    expect(canUseStartupFastPath(["--help"], {}, ["--import", "foo"])).toBe(false);
    expect(canUseStartupFastPath(["--help"], { OMEGA_ALLOW_INTRINSIC_MUTATION: "1" }, [])).toBe(false);
    expect(canUseStartupFastPath(["--help"], { OMEGA_ALLOW_INTRINSIC_MUTATION: "0" }, [])).toBe(true);
  });

  it("renders --help fast path with core onboarding commands", () => {
    let out = "";
    const result = tryRunStartupFastPath(
      ["--help"],
      {
        stdout: { write(chunk) { out += chunk; return true; } },
        stderr: { write() { return true; } },
        env: {}
      },
      { harden: false, execArgv: [] }
    );
    expect(result).toEqual({ handled: true, exitCode: 0 });
    expect(out).toBe(renderFastTopLevelHelp());
    expect(out).toContain("omega — terminal-first agent framework");
    expect(out).toContain("omega chat");
    expect(out).toContain("omega auth status");
  });

  it("reports auth status from connect.json and env without leaking raw secrets", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-"));
    dirs.push(dir);
    const rawSecret = ["sk", "fixture", "alpha", "0000000000000000"].join("-");
    const envSecret = ["sk", "fixture", "beta", "9999999999999999"].join("-");
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({
        tosAcknowledged: true,
        credentials: {
          openai: { authMode: "apiKey", apiKey: rawSecret }
        }
      }),
      { encoding: "utf8", mode: 0o600 }
    );

    const env = { OMEGA_HOME: dir, ANTHROPIC_API_KEY: envSecret };
    const report = inspectFastAuthStatus(env);
    expect(report.tosAcknowledged).toBe(true);
    const openai = report.vendors.find((v) => v.vendor === "openai");
    const anthropic = report.vendors.find((v) => v.vendor === "anthropic");
    expect(openai?.configured).toBe(true);
    expect(openai?.source).toBe("store");
    expect(openai?.preview).toBe(maskSecretPreview(rawSecret));
    expect(anthropic?.configured).toBe(true);
    expect(anthropic?.source).toBe("env");

    const text = formatFastAuthStatus(report);
    expect(text).toContain("openai: apiKey (stored)");
    expect(text).toContain("anthropic: apiKey (env ANTHROPIC_API_KEY)");
    expect(text).not.toContain(rawSecret);
    expect(text).not.toContain(envSecret);

    let jsonOut = "";
    const jsonRes = tryRunStartupFastPath(
      ["auth", "status", "--json"],
      {
        stdout: { write(chunk) { jsonOut += chunk; return true; } },
        stderr: { write() { return true; } },
        env
      },
      { harden: false, execArgv: [] }
    );
    expect(jsonRes).toEqual({ handled: true, exitCode: 0 });
    expect(jsonOut).not.toContain(rawSecret);
    const parsed = JSON.parse(jsonOut) as { tosAcknowledged: boolean };
    expect(parsed.tosAcknowledged).toBe(true);
  });

  it("reports when the environment overrides a saved default account", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-shadow-env-"));
    dirs.push(dir);
    const saved = "sk-saved-openai-account-123456";
    const runtime = "sk-runtime-openai-account-987654";
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({ credentials: { openai: { authMode: "apiKey", secret: saved, source: "manual" } } }),
      { encoding: "utf8", mode: 0o600 }
    );

    const report = inspectFastAuthStatus({ OMEGA_HOME: dir, OPENAI_API_KEY: runtime });
    const openai = report.vendors.find((entry) => entry.vendor === "openai");
    expect(openai?.source).toBe("env");
    expect(openai?.envVar).toBe("OPENAI_API_KEY");
    expect(openai?.overrideNote).toContain("saved default account is not used");
    const text = formatFastAuthStatus(report);
    expect(text).toContain("using OPENAI_API_KEY from the environment");
    expect(text).not.toContain(saved);
    expect(text).not.toContain(runtime);
  });

  it("reports when a key file overrides a saved default account", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-shadow-file-"));
    dirs.push(dir);
    const saved = "sk-saved-openrouter-account-123456";
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({ credentials: { openrouter: { authMode: "apiKey", secret: saved, source: "manual" } } }),
      { encoding: "utf8", mode: 0o600 }
    );
    writeFileSync(path.join(dir, "openrouter.key"), "sk-key-file-openrouter-987654\n", { encoding: "utf8", mode: 0o600 });

    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    const openrouter = report.vendors.find((entry) => entry.vendor === "openrouter");
    expect(openrouter?.source).toBe("key-file");
    expect(openrouter?.keyFile).toBe(path.join(dir, "openrouter.key"));
    expect(formatFastAuthStatus(report)).toContain("saved default account is not used");
  });

  it("reports unreadable providers and keyring stores", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-store-errors-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "providers.json"), "{ not valid json", { encoding: "utf8", mode: 0o600 });
    writeFileSync(path.join(dir, "auth.json"), "[not an object]", { encoding: "utf8", mode: 0o600 });

    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    expect(report.credentialStoreErrors?.map((entry) => entry.path)).toEqual([
      path.join(dir, "auth.json"),
      path.join(dir, "providers.json")
    ].sort());
    expect(formatFastAuthStatus(report)).toContain("unreadable credential store");
  });

  it("reads OmegaConnectStore secret/source credentials without leaking raw secrets", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-secret-"));
    dirs.push(dir);
    const rawSecret = "placeholder-anthropic-key";
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({
        version: 1,
        tosAcknowledged: false,
        credentials: {
          anthropic: { vendor: "anthropic", authMode: "apiKey", secret: rawSecret, source: "manual" }
        }
      }),
      { encoding: "utf8", mode: 0o600 }
    );

    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    const anthropic = report.vendors.find((v) => v.vendor === "anthropic");
    expect(anthropic?.configured).toBe(true);
    expect(anthropic?.source).toBe("store");
    expect(anthropic?.credentialSource).toBe("manual");
    expect(anthropic?.preview).toBe("secret(anthropic-apiKey:…-key)");

    const text = formatFastAuthStatus(report);
    expect(text).toContain("anthropic: apiKey (manual) secret(anthropic-apiKey:…-key)");
    expect(text).not.toContain(rawSecret);
  });

  it("reports both OmegaConnectStore secret credentials and AGENTCC_API_KEY one-key gateway without leaking secrets", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-combined-"));
    dirs.push(dir);
    const rawSecret = "placeholder-openai-key";
    const rawGatewayKey = ["sk", "agentcc", "fast", "fixture", "12345678"].join("-");
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({
        version: 1,
        tosAcknowledged: true,
        credentials: {
          openai: { vendor: "openai", authMode: "apiKey", secret: rawSecret, source: "manual" }
        }
      }),
      { encoding: "utf8", mode: 0o600 }
    );

    const report = inspectFastAuthStatus({
      OMEGA_HOME: dir,
      AGENTCC_API_KEY: rawGatewayKey,
      OMEGA_GATEWAY_URL: "http://127.0.0.1:18090"
    });
    expect(report.oneKeyGateway).toEqual({
      configured: true,
      envVar: "AGENTCC_API_KEY",
      baseUrl: "http://127.0.0.1:18090/v1"
    });
    const openai = report.vendors.find((v) => v.vendor === "openai");
    expect(openai?.configured).toBe(true);
    expect(openai?.credentialSource).toBe("manual");

    const text = formatFastAuthStatus(report);
    expect(text).toContain("future-agi gateway: apiKey (env AGENTCC_API_KEY -> http://127.0.0.1:18090/v1) — one-key routing active");
    expect(text).toContain("openai: apiKey (manual) secret(openai-apiKey:…-key)");
    expect(text).not.toContain(rawSecret);
    expect(text).not.toContain(rawGatewayKey);
  });

  it("redacts credential-shaped spans from text", () => {
    const sample = ["sk", "abc12345678901234567890"].join("-");
    expect(redactFastPathText(`failed with ${sample}`)).toBe("failed with [redacted]");
  });

  it("BUG-002 & BUG-018: honors ANTHROPIC_AUTH_TOKEN and surfaces configured vendors above the unconfigured summary", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-token-"));
    dirs.push(dir);
    const token = ["proxy", "ant", "token", "987654"].join("-");
    const report = inspectFastAuthStatus({ OMEGA_HOME: dir, ANTHROPIC_AUTH_TOKEN: token });
    const anthropic = report.vendors.find((v) => v.vendor === "anthropic");
    expect(anthropic?.configured).toBe(true);
    expect(anthropic?.source).toBe("env");
    expect(anthropic?.envVar).toBe("ANTHROPIC_AUTH_TOKEN");
    const text = formatFastAuthStatus(report);
    expect(text).toContain("anthropic: apiKey (env ANTHROPIC_AUTH_TOKEN)");
    expect(text).toContain("not configured (");
    expect(text.indexOf("anthropic:")).toBeLessThan(text.indexOf("not configured ("));
    expect(text).not.toContain(token);
  });

  it("BUG-013: surfaces corrupt connect.json with a loud error and non-zero exit code", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-corrupt-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "connect.json"), "{ not valid json", { encoding: "utf8", mode: 0o600 });
    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    expect(report.storeError).toBeTruthy();
    const text = formatFastAuthStatus(report);
    expect(text).toContain("WARNING: unreadable credential store");
    expect(text).toContain("repair or remove");
    let out = "";
    const res = tryRunStartupFastPath(
      ["auth", "status"],
      {
        stdout: { write(chunk) { out += chunk; return true; } },
        stderr: { write() { return true; } },
        env: { OMEGA_HOME: dir }
      },
      { harden: false, execArgv: [] }
    );
    expect(res).toEqual({ handled: true, exitCode: 1 });
    expect(out).toContain("WARNING: unreadable credential store");
  });

  it("refuses a symlinked connect.json on auth status without following it", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-symlink-"));
    const targetDir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-target-"));
    dirs.push(dir, targetDir);
    const target = path.join(targetDir, "real-connect.json");
    const rawSecret = ["sk", "symlink", "fixture", "0000000000000001"].join("-");
    writeFileSync(
      target,
      JSON.stringify({
        version: 1,
        tosAcknowledged: true,
        credentials: { openai: { vendor: "openai", authMode: "apiKey", secret: rawSecret, source: "manual" } }
      }),
      { encoding: "utf8", mode: 0o600 }
    );
    symlinkSync(target, path.join(dir, "connect.json"));

    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    expect(report.storeError).toMatch(/symbolic link/i);
    expect(report.vendors.find((v) => v.vendor === "openai")?.source).toBe("none");

    let out = "";
    const res = tryRunStartupFastPath(
      ["auth", "status"],
      { stdout: { write(chunk) { out += chunk; return true; } }, stderr: { write() { return true; } }, env: { OMEGA_HOME: dir } },
      { harden: false, execArgv: [] }
    );
    expect(res).toEqual({ handled: true, exitCode: 1 });
    expect(out).toContain("symbolic links are not permitted");
    expect(out).not.toContain(rawSecret);
  });

  it("refuses a FIFO connect.json immediately without hanging on auth status", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-fifo-"));
    dirs.push(dir);
    const fifoPath = path.join(dir, "connect.json");
    execFileSync("mkfifo", ["-m", "600", fifoPath]);

    const started = Date.now();
    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(report.storeError).toMatch(/not a regular file/i);

    let out = "";
    const res = tryRunStartupFastPath(
      ["auth", "status"],
      { stdout: { write(chunk) { out += chunk; return true; } }, stderr: { write() { return true; } }, env: { OMEGA_HOME: dir } },
      { harden: false, execArgv: [] }
    );
    expect(res).toEqual({ handled: true, exitCode: 1 });
    expect(out).toContain("not a regular file");
  });

  it("refuses a world/group-readable (0644) connect.json on auth status", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-0644-"));
    dirs.push(dir);
    const file = path.join(dir, "connect.json");
    const rawSecret = ["sk", "mode644", "fixture", "0000000000000002"].join("-");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        tosAcknowledged: true,
        credentials: { openrouter: { vendor: "openrouter", authMode: "apiKey", secret: rawSecret, source: "manual" } }
      }),
      { encoding: "utf8", mode: 0o600 }
    );
    chmodSync(file, 0o644);

    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    expect(report.storeError).toMatch(/group\/other-accessible.*644.*chmod 600/i);
    expect(report.vendors.find((v) => v.vendor === "openrouter")?.source).toBe("none");

    let out = "";
    const res = tryRunStartupFastPath(
      ["auth", "status"],
      { stdout: { write(chunk) { out += chunk; return true; } }, stderr: { write() { return true; } }, env: { OMEGA_HOME: dir } },
      { harden: false, execArgv: [] }
    );
    expect(res).toEqual({ handled: true, exitCode: 1 });
    expect(out).toContain("chmod 600");
    expect(out).not.toContain(rawSecret);
  });

  it("quarantines stored anthropic OAuth tokens on fast auth status", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-fast-auth-quarantine-"));
    dirs.push(dir);
    writeFileSync(
      path.join(dir, "connect.json"),
      JSON.stringify({
        version: 1,
        tosAcknowledged: true,
        credentials: {
          anthropic: {
            vendor: "anthropic",
            authMode: "oauth",
            secret: "test-anthropic-oauth-fixture-value",
            source: "manual",
            meta: { oauthFlow: "anthropic-pkce" }
          }
        }
      }),
      { encoding: "utf8", mode: 0o600 }
    );
    const report = inspectFastAuthStatus({ OMEGA_HOME: dir });
    const anthropic = report.vendors.find((v) => v.vendor === "anthropic");
    expect(anthropic?.configured).toBe(false);
    expect(anthropic?.quarantined).toBe(true);
    const text = formatFastAuthStatus(report);
    expect(text).toContain("kept in quarantine");
    expect(text).toContain("omega chat --backend claude-code");
  });
});

/** Each file's JavaScript, transpiled once for all the walks below. */
const transpiled = new Map<string, string>();

/**
 * Every static import of `entry`, followed through this package: the chain to `@omega/core`, or to the file `target`, or
 * undefined when none leads there. An `import("@omega/core")` in a file on the way counts too: it keeps every export of core in install.sh's bundle,
 * which that build refuses. Load one export through a small file that re-exports it, as connect/core-file-lock.ts does.
 */
function staticChainToCore(entry: string, target?: string): string | undefined {
  const base = fileURLToPath(new URL(".", import.meta.url));
  const seen = new Set<string>([entry]);
  const queue: string[][] = [[entry]];
  for (let chain = queue.shift(); chain !== undefined; chain = queue.shift()) {
    const file = chain[chain.length - 1]!;
    // Transpiled as the build does it, so a type-only import is gone; an awaited import() is not a static one.
    const js = transpiled.get(file) ?? ts.transpileModule(readFileSync(path.join(base, file), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      fileName: file
    }).outputText;
    transpiled.set(file, js);
    if (target === undefined && /\bimport\(\s*["']@omega\/core["']\s*\)/u.test(js)) return [...chain, 'import("@omega/core")'].join(" -> ");
    for (const found of js.matchAll(/^(?:import|export)\b(?:[^;"']*?\bfrom)?\s*["']([^"']+)["']/gmu)) {
      const specifier = found[1]!;
      if (target === undefined && (specifier === "@omega/core" || specifier.startsWith("@omega/core/"))) return [...chain, specifier].join(" -> ");
      if (!specifier.startsWith(".")) continue;
      const stem = path.posix.join(path.posix.dirname(file), specifier).replace(/\.js$/u, "");
      const next = [`${stem}.ts`, `${stem}.tsx`, `${stem}.js`].find((candidate) => existsSync(path.join(base, candidate)));
      expect(next, `${file} imports ${specifier}`).toBeDefined();
      if (next === target) return [...chain, next!].join(" -> ");
      if (!seen.has(next!)) {
        seen.add(next!);
        queue.push([...chain, next!]);
      }
    }
  }
  return undefined;
}

describe("the chat help page, the first chat screen and the stores they read start without @omega/core", () => {
  it.each([
    ["omega chat --help", "chat/help-text.ts"],
    ["the check before the first screen", "user-data-migration-probe.ts"],
    ["the first chat screen", "chat/tui/fast-boot.tsx"],
    ["the dispatcher that starts them", "cli-fast-dispatch.ts"],
    ["the connect store", "connect/store.ts"],
    ["the provider store", "providers/provider-store.ts"]
  ])("%s: no static import leads to @omega/core", (_what, entry) => {
    expect(staticChainToCore(entry)).toBeUndefined();
  });

  it("control: the full app, loaded after the first screen, does reach it", () => {
    expect(staticChainToCore("chat/tui/entry.tsx")).toMatch(/^chat\/tui\/entry\.tsx -> .*@omega\/core/u);
  });

  it("each file loaded ahead of the full app is one it needs", () => {
    // backend-bridge.ts loads chat-command.ts to start the session, so what that file imports is needed too.
    const starts = ["chat/tui/entry.tsx", "chat-command.ts"];
    const ahead = CHAT_APP_PARTS.map(([file]) => file).filter((file) => !file.includes("/app-parts/"));
    const needed = (file: string) => starts.some((start) => start === file || staticChainToCore(start, file) !== undefined);
    expect(ahead.filter((file) => !needed(file))).toEqual([]);
    expect(needed("chat/help-text.ts.missing")).toBe(false);
  }, 60_000);
});

describe("omega auth status and the vendors' key variables", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "omega-auth-status-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });
  // A vendor with no key variable (a subscription) has nothing in the environment to report.
  const variables = CONNECT_VENDORS.flatMap((vendor) =>
    vendorApiKeyEnvNames(vendor).map((name) => [vendor, name] as const)
  );

  it("the fast path has every vendor's variables, in the order the vendor table has them", () => {
    const table = CONNECT_VENDORS.map((vendor) => [vendor, ...vendorApiKeyEnvNames(vendor)]).filter((row) => row.length > 1);
    const byVendor = (a: readonly string[], b: readonly string[]) => (a[0]! < b[0]! ? -1 : 1);
    expect(table.length).toBeGreaterThan(35);
    expect([...FAST_VENDORS].sort(byVendor)).toEqual(table.sort(byVendor));
  });

  it.each(variables)("%s: names %s, in text and in JSON", async (vendor, name) => {
    const env = { OMEGA_HOME: home, [name]: "placeholder-key" };
    const report = inspectFastAuthStatus(env);
    expect(report.vendors.find((entry) => entry.vendor === vendor)).toMatchObject({
      configured: true,
      source: "env",
      envVar: name
    });
    const line = `  ${vendor}: apiKey (env ${name})`;
    expect(formatFastAuthStatus(report)).toContain(line);

    // The full command, which runs when the fast path stands down.
    let out = "";
    const io = {
      stdout: { write: (text: string) => ((out += text), true) },
      env,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false,
      fetch: (async () => {
        throw new Error("no request may be sent");
      }) as unknown as typeof fetch,
      probeClaudeCodeAuth: async () => ({ installed: false, loggedIn: false, reason: "not found" })
    } as unknown as AuthCommandIo;
    expect(await authCommand(["status"], io)).toBe(0);
    expect(out).toContain(line);
    expect(out).not.toContain("placeholder-key");
  });
});

describe("omega auth status and the vendors' key variables", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "omega-auth-status-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });
  // A vendor with no key variable (a subscription) has nothing in the environment to report.
  const variables = CONNECT_VENDORS.flatMap((vendor) =>
    vendorApiKeyEnvNames(vendor).map((name) => [vendor, name] as const)
  );

  it("the fast path has every vendor's variables, in the order the vendor table has them", () => {
    const table = CONNECT_VENDORS.map((vendor) => [vendor, ...vendorApiKeyEnvNames(vendor)]).filter((row) => row.length > 1);
    const byVendor = (a: readonly string[], b: readonly string[]) => (a[0]! < b[0]! ? -1 : 1);
    expect(table.length).toBeGreaterThan(35);
    expect([...FAST_VENDORS].sort(byVendor)).toEqual(table.sort(byVendor));
  });

  it.each(variables)("%s: names %s, in text and in JSON", async (vendor, name) => {
    const env = { OMEGA_HOME: home, [name]: "placeholder-key" };
    const report = inspectFastAuthStatus(env);
    expect(report.vendors.find((entry) => entry.vendor === vendor)).toMatchObject({
      configured: true,
      source: "env",
      envVar: name
    });
    const line = `  ${vendor}: apiKey (env ${name})`;
    expect(formatFastAuthStatus(report)).toContain(line);

    // The full command, which runs when the fast path stands down.
    let out = "";
    const io = {
      stdout: { write: (text: string) => ((out += text), true) },
      env,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false,
      fetch: (async () => {
        throw new Error("no request may be sent");
      }) as unknown as typeof fetch,
      probeClaudeCodeAuth: async () => ({ installed: false, loggedIn: false, reason: "not found" })
    } as unknown as AuthCommandIo;
    expect(await authCommand(["status"], io)).toBe(0);
    expect(out).toContain(line);
    expect(out).not.toContain("placeholder-key");
  });
});
