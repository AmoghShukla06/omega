// The official LangGraph SDK clients, Python `langgraph_sdk` (async) and JS `@langchain/langgraph-sdk`, speaking the v3 thread-stream
// protocol over SSE (`POST /threads/{id}/commands`, `POST /threads/{id}/stream/events`) and over WebSocket (a GET upgrade on
// `/threads/{id}/stream/events`, the `ws-` rows) against omega serve's LangGraph-wire mount on loopback, with the real Python LangGraph graphs of the SDK conformance suite (an interrupt, a plain graph, a slow
// graph). One row per contract case; each driver reports what each case did and this file pins that every row passes.
// Deterministic, no model calls. Opt in only on a provisioned runtime: OMEGA_CLOUD_PROCESS_TESTS, Linux, a built workspace,
// PYTHON (or $HOME/py312/bin/python) with the pinned langgraph-sdk, and LANGGRAPH_JS_SDK_DIR naming a folder where
// `npm ci` installed langgraph-sdk-v3/js/package-lock.json (langgraph-sdk-v3/README.md).
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const run = promisify(execFile);
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const HERE = fileURLToPath(new URL("./langgraph-sdk-v3/", import.meta.url));
const CONFORMANCE = fileURLToPath(new URL("./langgraph-sdk-conformance/", import.meta.url));
// The JS driver is a test fixture the test copies into the project and runs as its own process, so it lives outside src/.
const JS_DRIVER = fileURLToPath(new URL("../../test/langgraph-sdk-v3/driver.mjs", import.meta.url));
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: the LangGraph SDK v3 thread-stream suite requires OMEGA_CLOUD_PROCESS_TESTS, Linux, a built workspace, a provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python) and LANGGRAPH_JS_SDK_DIR");

interface Row { outcome: "pass" | "error"; status: number | null; detail: string }
const ROWS = ["complete", "resume-since", "interrupt-resume", "cancelled", "auth-401", "unknown-thread-404",
  "ws-complete", "ws-resume-since", "ws-interrupt-resume", "ws-cancelled", "ws-auth-401", "ws-unknown-thread-404", "ws-disconnect", "ws-backpressure"] as const;
const PY_PIN = /^langgraph-sdk==(\S+)/m.exec(readFileSync(path.join(CONFORMANCE, "requirements.lock"), "utf8"))?.[1];
const JS_PIN = (JSON.parse(readFileSync(path.join(HERE, "js", "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies["@langchain/langgraph-sdk"];

describe.skipIf(!ready)("the official LangGraph SDK v3 clients over SSE and WebSocket against the LangGraph-wire mount", () => {
  let handle: AgentServerHandle | undefined;
  let root = "";
  let token = "";
  let interpreter = "";
  let env: Record<string, string> = {};
  const rows = new Map<string, Promise<Record<string, Row>>>();

  beforeAll(async () => {
    interpreter = process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
    if (!path.isAbsolute(interpreter) || path.basename(path.dirname(interpreter)) !== "bin" ||
        !existsSync(interpreter) || !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
      throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
    }
    const sdk = process.env.LANGGRAPH_JS_SDK_DIR ?? "";
    const manifest = path.join(sdk, "node_modules", "@langchain", "langgraph-sdk", "package.json");
    if (!path.isAbsolute(sdk) || !existsSync(manifest)) throw new Error("SETUP_ERROR: LANGGRAPH_JS_SDK_DIR must name the absolute folder where langgraph-sdk-v3/js was installed with npm ci");
    expect((JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version, "the installed @langchain/langgraph-sdk must be the version js/package.json pins").toBe(JS_PIN);
    const parent = path.join(REPO, ".omega", "langgraph-sdk-v3");
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(path.join(parent, "project-"));
    env = {
      PATH: [path.dirname(process.execPath), path.dirname(interpreter), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false", LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    const installed = execFileSync(interpreter, ["-I", "-B", "-c",
      "import sys, importlib.metadata as m, langgraph, langchain_core, aiosqlite, langchain_protocol; assert sys.version_info[:3] == (3, 12, 3), sys.version; print(m.version('langgraph-sdk'))"],
      { cwd: root, env, timeout: 15_000, encoding: "utf8" }).trim();
    expect(installed, "the installed langgraph-sdk must be the version the conformance requirements.lock pins").toBe(PY_PIN);
    await symlink(path.dirname(path.dirname(interpreter)), path.join(root, ".venv"), "dir");
    await symlink(path.join(sdk, "node_modules"), path.join(root, "node_modules"), "dir");
    await writeFile(path.join(root, "graph.py"), readFileSync(path.join(CONFORMANCE, "graph.py")));
    await writeFile(path.join(root, "driver.mjs"), readFileSync(JS_DRIVER));
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:agent", plain: "./graph.py:plain", slow: "./graph.py:slow" } }));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
    token = mintServeToken();
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
  }, 120_000);

  afterAll(async () => {
    try { await handle?.close(); } finally { if (root !== "") await rm(root, { recursive: true, force: true }); }
  });

  const rowsOf = (sdk: "python" | "js"): Promise<Record<string, Row>> => {
    let pending = rows.get(sdk);
    if (pending === undefined) {
      const [command, args] = sdk === "python"
        ? [interpreter, ["-I", "-B", path.join(HERE, "driver.py"), handle!.url, token]]
        : [process.execPath, [path.join(root, "driver.mjs"), handle!.url, token]];
      pending = run(command, args, { cwd: root, env, timeout: 600_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).then(out => {
        const line = out.stdout.split("\n").find(entry => entry.startsWith("ROWS:"));
        if (line === undefined) throw new Error(`no ROWS line\n${out.stdout}\n${out.stderr}`);
        const parsed = JSON.parse(line.slice(5)) as Record<string, Row>;
        console.info(`${sdk}\n  ${Object.entries(parsed).map(([name, row]) => `${name}: ${row.outcome}${row.status === null ? "" : ` ${row.status}`} ${row.detail}`).join("\n  ")}`);
        return parsed;
      });
      rows.set(sdk, pending);
    }
    return pending;
  };

  for (const [sdk, label] of [["python", `langgraph_sdk ${PY_PIN} (Python, async)`], ["js", `@langchain/langgraph-sdk ${JS_PIN} (JS)`]] as const) {
    for (const name of ROWS) {
      it(`${label}: ${name}`, async () => {
        const got = (await rowsOf(sdk))[name];
        expect(got, `row ${name} was not reported`).toBeDefined();
        expect({ outcome: got!.outcome, status: got!.status, detail: got!.outcome === "pass" ? "" : got!.detail }).toEqual({ outcome: "pass", status: null, detail: "" });
      }, 620_000);
    }
  }
});
