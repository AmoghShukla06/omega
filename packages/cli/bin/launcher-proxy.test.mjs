import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  envProxyExecArgv,
  hasProxyEnvironment,
  nodeSupportsEnvProxy,
  shouldReexecWithEnvProxy,
} from "./launcher-proxy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const checkNode = path.join(here, "check-node.mjs");

function withoutUseEnvProxy(options = {}) {
  const env = { ...process.env, ...options };
  if (env.NODE_OPTIONS !== undefined) {
    env.NODE_OPTIONS = env.NODE_OPTIONS.replace(/(?:^|\s)--use-env-proxy(?=\s|$)/gu, " ").trim();
  }
  delete env.NODE_USE_ENV_PROXY;
  return env;
}

test("detects the Node releases that support native env proxy startup", () => {
  assert.equal(nodeSupportsEnvProxy("22.20.0"), false);
  assert.equal(nodeSupportsEnvProxy("22.21.0"), true);
  assert.equal(nodeSupportsEnvProxy("23.0.0"), false);
  assert.equal(nodeSupportsEnvProxy("24.0.0"), true);
  assert.equal(nodeSupportsEnvProxy("24.4.0"), true);
});

test("requires a configured HTTP(S) proxy and avoids a second re-exec", () => {
  assert.equal(hasProxyEnvironment({ HTTPS_PROXY: " http://proxy.internal " }), true);
  assert.equal(hasProxyEnvironment({ HTTPS_PROXY: "", HTTP_PROXY: "" }), false);
  assert.equal(
    shouldReexecWithEnvProxy({
      version: "22.21.0",
      env: { HTTPS_PROXY: "http://proxy" },
      execArgv: [],
    }),
    true,
  );
  assert.equal(
    shouldReexecWithEnvProxy({
      version: "22.21.0",
      env: { HTTPS_PROXY: "http://proxy", NODE_USE_ENV_PROXY: "1" },
      execArgv: [],
    }),
    false,
  );
  assert.equal(
    shouldReexecWithEnvProxy({
      version: "22.21.0",
      env: { HTTPS_PROXY: "http://proxy" },
      execArgv: ["--use-env-proxy"],
    }),
    false,
  );
  assert.deepEqual(
    envProxyExecArgv({
      execArgv: ["--trace-warnings"],
      argv: [process.execPath, "/tmp/omega.mjs", "--flag"],
    }),
    ["--trace-warnings", "/tmp/omega.mjs", "--flag"],
  );
});

test("the source launcher re-execs once and preserves the launcher argv", {
  skip: !nodeSupportsEnvProxy(process.versions.node),
}, () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-launcher-proxy-"));
  const probe = path.join(root, "probe.mjs");
  const env = withoutUseEnvProxy({
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "",
    https_proxy: "",
    http_proxy: "",
  });
  writeFileSync(
    probe,
    [
      `import ${JSON.stringify(pathToFileURL(checkNode).href)};`,
      "process.stdout.write(JSON.stringify({ execArgv: process.execArgv, argv: process.argv.slice(1), nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY }) + '\\n');",
    ].join("\n"),
  );
  try {
    const result = spawnSync(process.execPath, [probe, "--probe", "value"], {
      env,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const observed = JSON.parse(result.stdout);
    assert.ok(!observed.execArgv.includes("--use-env-proxy"), result.stdout);
    assert.equal(observed.nodeUseEnvProxy, "1");
    assert.deepEqual(observed.argv, [probe, "--probe", "value"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not duplicate terminal SIGINT through the re-exec wrapper", {
  skip: !nodeSupportsEnvProxy(process.versions.node),
}, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-launcher-proxy-signal-"));
  const probe = path.join(root, "signal-probe.mjs");
  const env = withoutUseEnvProxy({
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "",
    https_proxy: "",
    http_proxy: "",
  });
  writeFileSync(
    probe,
    [
      `import ${JSON.stringify(pathToFileURL(checkNode).href)};`,
      "let signals = 0;",
      'process.on("SIGINT", () => { signals += 1; process.stdout.write(`signal-count:${signals}\\n`); setTimeout(() => process.exit(0), 20); });',
      'process.stdout.write("ready\\n");',
      "setTimeout(() => process.exit(2), 3000);",
    ].join("\n"),
  );
  const child = spawn(process.execPath, [probe], {
    detached: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`signal probe did not become ready: ${stderr}`)),
        1000,
      );
      child.stdout.on("data", (chunk) => {
        if (chunk.includes("ready\n")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    process.kill(-child.pid, "SIGINT");
    const result = await new Promise((resolve) => {
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    assert.equal(result.code, 0, `${stderr}${stdout}`);
    assert.equal(result.signal, null);
    assert.equal((stdout.match(/signal-count:/gu) ?? []).length, 1, `${stderr}${stdout}`);
    assert.ok(stdout.includes("signal-count:1"), `${stderr}${stdout}`);
  } finally {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The process group already exited.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("passes SIGUSR2 on to the Omega it started and keeps running", {
  skip: process.platform === "win32" || !nodeSupportsEnvProxy(process.versions.node),
}, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-launcher-proxy-usr2-"));
  const probe = path.join(root, "usr2-probe.mjs");
  const env = withoutUseEnvProxy({ HTTPS_PROXY: "http://127.0.0.1:9" });
  writeFileSync(
    probe,
    [
      `import ${JSON.stringify(pathToFileURL(checkNode).href)};`,
      "let signals = 0;",
      'process.on("SIGUSR2", () => { signals += 1; process.stdout.write(`usr2:${signals} from:${process.ppid}\\n`); });',
      'process.on("SIGTERM", () => process.exit(0));',
      'process.stdout.write("ready\\n");',
      "setTimeout(() => process.exit(2), 15_000);",
    ].join("\n"),
  );
  const child = spawn(process.execPath, [probe], {
    detached: true,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, "ready");
    // To the started process only, as `kill -USR2 <pid>` sends it. Twice: the first must not end it.
    for (const count of [1, 2]) {
      child.kill("SIGUSR2");
      assert.equal((await lines.next()).value, `usr2:${count} from:${child.pid}`);
    }
    child.kill("SIGTERM");
    assert.deepEqual(await closed, { code: 0, signal: null });
  } finally {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The process group already exited.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("loads proxy variables from a leading env file before re-exec", {
  skip: !nodeSupportsEnvProxy(process.versions.node),
}, () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-launcher-proxy-env-file-"));
  const probe = path.join(root, "probe.mjs");
  const envFile = path.join(root, "omega.env");
  const env = withoutUseEnvProxy({
    HTTPS_PROXY: "",
    HTTP_PROXY: "",
    https_proxy: "",
    http_proxy: "",
  });
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) delete env[name];
  writeFileSync(envFile, "HTTPS_PROXY=http://127.0.0.1:9" + String.fromCharCode(10));
  writeFileSync(
    probe,
    [
      `import ${JSON.stringify(pathToFileURL(checkNode).href)};`,
      "process.stdout.write(JSON.stringify({ execArgv: process.execArgv, argv: process.argv.slice(1), nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY, httpsProxy: process.env.HTTPS_PROXY }) + String.fromCharCode(10));",
    ].join(String.fromCharCode(10)),
  );
  try {
    const result = spawnSync(process.execPath, [probe, "--env-file", envFile, "--probe"], {
      env,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const observed = JSON.parse(result.stdout);
    assert.equal(observed.nodeUseEnvProxy, "1");
    assert.equal(observed.httpsProxy, "http://127.0.0.1:9");
    assert.deepEqual(observed.argv, [probe, "--probe"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
