#!/usr/bin/env node
// Release smoke test: run the langgraph-python starter with the packaged Omega CLI tarball or bundle,
// verify `omega init --template langgraph-python` + `omega serve` produces the starter output, and
// verify a raising Python graph reports its exception class and message in both run output and serve logs.
//
//   node scripts/release/langgraph-python-starter-smoke.mjs --bundle packages/cli/dist-bundle [--work <dir>] [--python <bin>]
//   node scripts/release/langgraph-python-starter-smoke.mjs --tarball <omega.tgz> [--work <dir>] [--python <bin>]

import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

function runSync(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (res.error) throw res.error;
  return res;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs, server, getLogs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(
        `omega serve exited early (code=${server.exitCode}, signal=${server.signalCode}).\nLogs:\n${getLogs()}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `omega serve did not become healthy at ${baseUrl} within ${timeoutMs}ms.\nLogs:\n${getLogs()}`,
  );
}

async function stopServer(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((resolve) => server.once("exit", resolve));
  server.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
  }, 5_000);
  timer.unref();
  await exited;
  clearTimeout(timer);
}

async function resolveCliEntry({ bundle, tarball, workDir }) {
  if (tarball) {
    const extractDir = path.join(workDir, "cli-unpacked");
    await mkdir(extractDir, { recursive: true });
    const untar = runSync("tar", ["-xzf", path.resolve(tarball), "-C", extractDir]);
    if (untar.status !== 0) throw new Error(`Failed to extract CLI tarball: ${untar.stderr}`);
    const pkgDir = path.join(extractDir, "package");
    const pkg = JSON.parse(await readFile(path.join(pkgDir, "package.json"), "utf8"));
    const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.omega;
    if (!binRel) throw new Error("CLI tarball package.json has no bin.omega entry");
    return path.join(pkgDir, binRel);
  }
  const bundleDir = path.resolve(bundle);
  const pkg = JSON.parse(await readFile(path.join(bundleDir, "package.json"), "utf8"));
  const binRel = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin?.omega ?? "omega.mjs");
  return path.join(bundleDir, binRel);
}

export async function runLangGraphPythonStarterSmoke({
  bundle,
  tarball,
  work,
  python,
  keepWork = false,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  const workDir = work
    ? path.resolve(work)
    : await mkdtemp(path.join(os.tmpdir(), "omega-lg-py-smoke-"));
  await mkdir(workDir, { recursive: true });
  const homeDir = path.join(workDir, "home");
  await mkdir(homeDir, { recursive: true });
  const cliEntry = await resolveCliEntry({ bundle, tarball, workDir });
  const env = {
    ...process.env,
    HOME: homeDir,
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_TELEMETRY: "0",
  };

  try {
    // 1. Scaffold the langgraph-python starter with the packaged CLI.
    const projectName = "greeter-py";
    const init = runSync(
      process.execPath,
      [cliEntry, "init", projectName, "--template", "langgraph-python"],
      {
        cwd: workDir,
        env,
      },
    );
    if (init.status !== 0) {
      throw new Error(
        `omega init --template langgraph-python failed (rc=${init.status}):\n${init.stdout}\n${init.stderr}`,
      );
    }
    const projectDir = path.join(workDir, projectName);
    const reqText = await readFile(path.join(projectDir, "requirements.txt"), "utf8");
    const graphText = await readFile(path.join(projectDir, "graph.py"), "utf8");
    if (!reqText.includes("orjson")) {
      throw new Error("langgraph-python starter requirements.txt is missing orjson pin");
    }
    if (!graphText.includes("from typing_extensions import TypedDict")) {
      throw new Error(
        "langgraph-python starter graph.py must import TypedDict from typing_extensions",
      );
    }
    log("ok   scaffolded langgraph-python starter with packaged CLI");

    // 2. Provision .venv in the starter folder unless a prebuilt Python with langgraph was given.
    const venvPython = path.join(
      projectDir,
      ".venv",
      process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
    );
    if (python) {
      env.OMEGA_PYTHON = path.resolve(python);
      log(`ok   using provided Python interpreter: ${env.OMEGA_PYTHON}`);
    } else {
      const venv = runSync("python3", ["-m", "venv", path.join(projectDir, ".venv")], {
        cwd: projectDir,
        env,
      });
      if (venv.status !== 0) {
        throw new Error(`python3 -m venv failed (rc=${venv.status}): ${venv.stderr}`);
      }
      const pip = runSync(
        venvPython,
        ["-m", "pip", "install", "--quiet", "-r", "requirements.txt"],
        { cwd: projectDir, env },
      );
      if (pip.status !== 0) {
        throw new Error(
          `pip install -r requirements.txt failed (rc=${pip.status}):\n${pip.stdout}\n${pip.stderr}`,
        );
      }
      log("ok   installed langgraph-python starter requirements into .venv");
    }

    // 3. Start `omega serve --project .` from the packaged CLI and execute the starter graph.
    const port = await freePort();
    const token = randomBytes(32).toString("base64url");
    let logs = "";
    const server = spawn(
      process.execPath,
      [cliEntry, "serve", "--project", projectDir, "--host", "127.0.0.1", "--port", String(port)],
      {
        cwd: projectDir,
        env: { ...env, OMEGA_SERVE_TOKEN: token },
      },
    );
    server.stdout.on("data", (chunk) => {
      logs += chunk.toString();
    });
    server.stderr.on("data", (chunk) => {
      logs += chunk.toString();
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      await waitForHealth(baseUrl, 30_000, server, () => logs);
      const res = await fetch(`${baseUrl}/studio/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ entry: "agent", input: { changeme: "hello" } }),
      });
      const body = await res.json();
      const out = body?.output ?? body;
      if (
        !res.ok ||
        body?.status !== "succeeded" ||
        out?.changeme !== "output from call_model for: hello"
      ) {
        throw new Error(
          `Unexpected langgraph-python starter run result (status=${res.status}): ${JSON.stringify(body)}\nLogs:\n${logs}`,
        );
      }
      log(`ok   langgraph-python starter returned ${JSON.stringify(body)}`);
    } finally {
      await stopServer(server);
    }

    // 4. Verify a raising Python graph surfaces exception class + message in BOTH run output and serve logs.
    const failDir = path.join(workDir, "failing-py");
    await mkdir(failDir, { recursive: true });
    if (!python && existsSync(path.join(projectDir, ".venv"))) {
      await symlink(
        path.join(projectDir, ".venv"),
        path.join(failDir, ".venv"),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    await writeFile(
      path.join(failDir, "langgraph.json"),
      await readFile(path.join(projectDir, "langgraph.json"), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(failDir, "graph.py"),
      [
        "from __future__ import annotations",
        "from typing_extensions import TypedDict",
        "from langgraph.graph import StateGraph",
        "class State(TypedDict):",
        "    changeme: str",
        "def call_model(state: State) -> dict[str, object]:",
        '    raise RuntimeError("starter smoke intentional boom")',
        'graph = StateGraph(State).add_node(call_model).add_edge("__start__", "call_model").compile(name="Failing")',
        "",
      ].join("\n"),
      "utf8",
    );

    const failPort = await freePort();
    let failLogs = "";
    const failEnv = {
      ...env,
      OMEGA_SERVE_TOKEN: token,
      ...(python ? {} : { OMEGA_PYTHON: venvPython }),
    };
    const failServer = spawn(
      process.execPath,
      [cliEntry, "serve", "--project", failDir, "--host", "127.0.0.1", "--port", String(failPort)],
      {
        cwd: failDir,
        env: failEnv,
      },
    );
    failServer.stdout.on("data", (chunk) => {
      failLogs += chunk.toString();
    });
    failServer.stderr.on("data", (chunk) => {
      failLogs += chunk.toString();
    });
    const failUrl = `http://127.0.0.1:${failPort}`;
    try {
      await waitForHealth(failUrl, 30_000, failServer, () => failLogs);
      const res = await fetch(`${failUrl}/studio/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ entry: "agent", input: { changeme: "hello" } }),
      });
      const text = await res.text();
      if (!text.includes("RuntimeError") || !text.includes("starter smoke intentional boom")) {
        throw new Error(
          `Failing Python graph output did not include exception class and message: status=${res.status} body=${text}\nLogs:\n${failLogs}`,
        );
      }
      await new Promise((r) => setTimeout(r, 200));
      if (
        !failLogs.includes("RuntimeError") ||
        !failLogs.includes("starter smoke intentional boom")
      ) {
        throw new Error(
          `Failing Python graph serve log did not include exception class and message.\nLogs:\n${failLogs}`,
        );
      }
      log("ok   raising Python graph surfaced RuntimeError + message in run output and serve logs");
    } finally {
      await stopServer(failServer);
    }

    return { ok: true, projectDir };
  } finally {
    if (!keepWork && !work) {
      await rm(workDir, { recursive: true, force: true });
    }
  }
}

export const STARTER_SMOKE_CONTRACT = Object.freeze({
  template: "langgraph-python",
  input: { changeme: "hello" },
  expectedOutput: { changeme: "output from call_model for: hello" },
});

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)
) {
  const { values } = parseArgs({
    options: {
      bundle: { type: "string" },
      tarball: { type: "string" },
      work: { type: "string" },
      python: { type: "string" },
    },
  });
  if (!values.bundle && !values.tarball) {
    process.stderr.write(
      "Usage: node scripts/release/langgraph-python-starter-smoke.mjs (--bundle <dir> | --tarball <tgz>) [--work <dir>] [--python <bin>]\n",
    );
    process.exit(2);
  }
  await runLangGraphPythonStarterSmoke({
    bundle: values.bundle,
    tarball: values.tarball,
    work: values.work,
    python: values.python,
  });
}
