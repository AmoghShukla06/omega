import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkDeployProject, LocalDeployError } from "@omega/agent-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

// The checker remains real. Only the Docker operation is simulated, never launched.
// No import of the new catalogue helper: the tests-only arm must fail assertions.
const docker = vi.hoisted(() => vi.fn());
vi.mock("@omega/agent-server", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/agent-server")>(),
  deployLocalDocker: docker
}));

const restores: Array<() => void> = [];
const environmentKeys = ["HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"] as const;
const ADAPTERS = ["autogen-agentchat", "claude-agent-sdk", "crewai", "google-adk", "langgraph", "openai-agents", "pydantic-ai", "strands-agents", "langgraph-js", "mastra", "vercel-ai"];
let root: string;
let home: string;
let processCalls: Array<{ mock: { calls: unknown[][] } }>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), "omega-deploy-p7-s2-"));
  home = path.join(root, "home");
  fs.mkdirSync(home);
  for (const key of environmentKeys) {
    const previous = process.env[key];
    process.env[key] = key === "HOME" ? home : path.join(home, key.toLowerCase());
    restores.push(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("unexpected network"); });
  restores.push(() => fetch.mockRestore());
  processCalls = [];
  for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"] as const) {
    const spy = vi.spyOn(childProcess, method).mockImplementation(() => { throw new Error("unexpected child process"); });
    processCalls.push(spy);
    restores.push(() => spy.mockRestore());
  }
  syncBuiltinESMExports();
  docker.mockReset();
  docker.mockResolvedValue({ name: "p7-s2", revision: 2, previousRevision: 1,
    url: "http://127.0.0.1:43123", studioUrl: null, tokenFile: path.join(home, "token"),
    container: "p7-s2-r2", image: "p7-s2:2", volume: "p7-s2-runs", entries: [],
    bundle: { files: 2, sha256: "a".repeat(64), excluded: [] } });
});

afterEach(() => {
  try {
    expect(globalThis.fetch).not.toHaveBeenCalled();
    for (const spy of processCalls) expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const restore of restores.splice(0).reverse()) restore();
    syncBuiltinESMExports();
    docker.mockReset();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: {
    print: (line: string) => { out.push(line); },
    printError: (line: string) => { err.push(line); },
    env: { HOME: home, XDG_STATE_HOME: path.join(home, "xdg_state_home") }
  } };
}

// Owned, pass-through spies, synchronized to consumers' named builtin imports.
function observeFileIo() {
  const reads = vi.spyOn(fs, "readFileSync");
  const writes = vi.spyOn(fs, "writeFileSync");
  const probes = [vi.spyOn(fs, "existsSync"), vi.spyOn(fs, "statSync"),
    vi.spyOn(fs, "lstatSync"), vi.spyOn(fs, "readdirSync"), vi.spyOn(fs, "accessSync")];
  const mutations = [vi.spyOn(fs, "mkdirSync"), vi.spyOn(fs, "renameSync"),
    vi.spyOn(fs, "unlinkSync"), vi.spyOn(fs, "rmSync"), vi.spyOn(fs, "copyFileSync")];
  syncBuiltinESMExports();
  restores.push(() => {
    for (const spy of [reads, writes, ...probes, ...mutations]) spy.mockRestore();
    syncBuiltinESMExports();
  });
  return { reads, writes, probes, mutations };
}

function expectNoFileIo(observed: ReturnType<typeof observeFileIo>) {
  for (const spy of [observed.reads, observed.writes, ...observed.probes, ...observed.mutations]) {
    expect(spy).not.toHaveBeenCalled();
  }
}

function expectCatalogue(text: string) {
  expect(text.split("\n")).toContain("Implemented Python SDK adapters (shipped capabilities, not project detection):");
  const adapterRows = [...text.matchAll(/^ {2}([a-z][a-z0-9-]+)(?: \| [^\n]+)?$/gmu)].map((match) => match[1]);
  expect(adapterRows).toEqual(ADAPTERS);
  expect(text).toMatch(/explicit Python (?:synchronous )?callable[^\n]*module:export[^\n]*replay/iu);
  expect(text).toMatch(/not an SDK adapter/iu);
  expect(text.split("\n")).toContain("Catalogue only: does not inspect project files or dependencies, import/execute project code, read environment values, or contact Docker/network.");
  expect(text).not.toMatch(/(?:API_KEY|TOKEN|SECRET|detected entries|found agents|--entry|--save|--image)/u);
}

function expectGuidance(text: string) {
  expect(text).toContain("omega deploy frameworks");
  expect(text).toContain("bridge.command");
  expect(text).toContain("omega.studio.json");
  expect(text).toContain("https://docs.futureagi.com/docs/omega/deploy/any-language");
  expect(text).toContain("omega init");
  expect(text).not.toMatch(/--entry|--save|--image|manifestless/iu);
}

function projectFixture(kind: "empty-folder" | "non-python-folder" | "non-executable-folder" | "empty-manifest" | "native" | "malformed") {
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const manifest = path.join(project, "omega.studio.json");
  const source = path.join(project, kind === "non-executable-folder" ? "agent.txt" : "agent.mjs");
  const marker = path.join(project, "module-executed");
  if (kind !== "empty-folder") {
    fs.writeFileSync(source, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'unexpected'); throw new Error('must not execute'); export const workflow = {};\n`);
  }
  if (kind === "native") fs.writeFileSync(manifest, JSON.stringify({ name: "p7-s2",
    entries: [{ id: "flow", kind: "workflow", module: "./agent.mjs", export: "workflow" }] }));
  if (kind === "empty-manifest") fs.writeFileSync(manifest, JSON.stringify({ name: "p7-s2", entries: [] }));
  if (kind === "malformed") fs.writeFileSync(manifest, "{not JSON");
  return { project, manifest, source, marker };
}

function checkerDiagnosis(project: string): string {
  try { checkDeployProject(project); }
  catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error("fixture unexpectedly passed the real checker");
}

describe("omega deploy P7 slice2 catalogue and guidance", () => {
  it("P7S2-R01 lists only shipped adapters and a separate explicit callable without project or credentials", async () => {
    const fixture = projectFixture("non-python-folder");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(fixture.project);
    restores.push(() => cwd.mockRestore());
    const observed = observeFileIo();
    const run = capture();
    const environmentRead = vi.fn(() => { throw new Error("catalogue must not read environment values"); });
    expect(await deployCommand(["frameworks"], { ...run.io, get env() { return environmentRead(); } })).toBe(0);
    expect(run.err).toEqual([]);
    expectCatalogue(run.out.join("\n"));
    expectGuidance(run.out.join("\n"));
    expect(environmentRead).not.toHaveBeenCalled();
    expectNoFileIo(observed);
    expect(docker).not.toHaveBeenCalled();
  });

  it.each([
    { id: "P7S2-R21", name: "autogen-agentchat", scope: "serializable AssistantAgent; caller-mediated save; message stream; no interrupts" },
    { id: "P7S2-R22", name: "claude-agent-sdk", scope: "ClaudeSDKClient; native sessions; text messages; no caller-selected sessions or interrupts" },
    { id: "P7S2-R23", name: "google-adk", scope: "root BaseAgent; native SQLite sessions; message/update streams; no interrupts" },
    { id: "P7S2-R24", name: "langgraph", scope: "CompiledStateGraph without configured checkpointer; native SQLite checkpoints; message/update streams; no interrupts" },
    { id: "P7S2-R25", name: "openai-agents", scope: "Agent; native SQLite sessions; message/update streams; no interrupts/tool approvals" },
    { id: "P7S2-R26", name: "pydantic-ai", scope: "Agent; caller-mediated save; final-only (no streams); no interrupts" },
    { id: "P7S2-R27", name: "strands-agents", scope: "Agent (no external state managers/storage or stateful models); native snapshots; message stream; no interrupts" }
  ])("$id states the implemented $name adapter scope without I/O", async ({ name, scope }) => {
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["frameworks"], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    const rows = run.out.join("\n").split("\n").filter((line) => line.startsWith(`  ${name} | `));
    expect(rows).toEqual([`  ${name} | implemented | ${scope}`]);
    expectNoFileIo(observed);
    expect(docker).not.toHaveBeenCalled();
  });

  it("lists langgraph-js under the Node adapters", async () => {
    const run = capture();
    expect(await deployCommand(["frameworks"], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(run.out.join("\n")).toContain([
      "Explicit Python synchronous callable: module:export; replay state (not an SDK adapter or automatic discovery).",
      "",
      "Implemented Node adapters (a root langgraph.json selects the graph):",
      "  langgraph-js | implemented | CompiledStateGraph selected by langgraph.json (.js, .mjs, .ts, .mts, .cts) without a configured checkpointer; native thread checkpoints managed by the Node bridge; object input passed to the graph; final channel values as output; message stream; no interrupts",
      "  claude-agent-sdk (Node) | implemented | Claude Agent SDK adapter via Node bridge",
      "  mastra | implemented | Mastra Agent adapter via Node bridge",
      "  vercel-ai | implemented | Vercel AI SDK adapter via Node bridge",
      "",
      "Catalogue only: does not inspect project files or dependencies, import/execute project code, read environment values, or contact Docker/network."
    ].join("\n"));
  });

  it.each([
    { id: "P7S2-R02", flag: "--help" }, { id: "P7S2-R03", flag: "-h" }
  ])("$id provides frameworks-specific help without I/O", async ({ flag }) => {
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["frameworks", flag], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    const text = run.out.join("\n");
    expect(text).toContain("omega deploy frameworks");
    expect(text).toContain("--help");
    expect(text).toContain("-h");
    expectCatalogue(text);
    expect(text).not.toBe(deployHelp());
    expectNoFileIo(observed);
    expect(docker).not.toHaveBeenCalled();
  });

  it("P7S2-R04 advertises frameworks in top-level help and invalid-option usage without changing exit 1", async () => {
    const observed = observeFileIo();
    const help = capture(), invalid = capture();
    expect(await deployCommand(["--help", "--all"], help.io)).toBe(0);
    // The full page opens with its index (deploy-help-index.test.ts), then the reference unchanged.
    expect(help.out.join("\n").startsWith("omega deploy: the full reference. ")).toBe(true);
    expect(help.out.join("\n").endsWith(`\n${deployHelp()}`)).toBe(true);
    expect(help.out.join("\n")).toContain("omega deploy frameworks");
    expect(await deployCommand(["--p7-s2-unknown"], invalid.io)).toBe(1);
    expect(invalid.err.join("\n")).toContain("omega deploy frameworks");
    expect(invalid.out).toEqual([]);
    expectNoFileIo(observed);
    expect(docker).not.toHaveBeenCalled();
  });

  it.each([
    { id: "P7S2-R05", args: ["unexpected"] },
    { id: "P7S2-R06", args: ["--project", "missing"] },
    { id: "P7S2-R07", args: ["--local-docker"] },
    { id: "P7S2-R08", args: ["--control-plane", "https://example.invalid"] },
    { id: "P7S2-R09", args: ["--token-file", "missing"] },
    { id: "P7S2-R10", args: ["--entry", "agent:run"] },
    { id: "P7S2-R11", args: ["--json"] },
    { id: "P7S2-R12", args: ["--help", "--unexpected"] },
    { id: "P7S2-R13", args: ["--unexpected", "-h"] },
    { id: "P7S2-R14", args: ["--help=value"] }
  ])("$id refuses unsupported frameworks arguments with exit 2 before side effects", async ({ args }) => {
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["frameworks", ...args], run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("omega deploy frameworks");
    expect(run.err.join("\n")).toMatch(/accepts|unsupported|unknown|usage/iu);
    expectNoFileIo(observed);
    expect(docker).not.toHaveBeenCalled();
  });

  it.each([
    { id: "P7S2-R15", kind: "empty-folder", json: false },
    { id: "P7S2-R16", kind: "empty-folder", json: true },
    { id: "P7S2-R17", kind: "non-executable-folder", json: false },
    { id: "P7S2-R18", kind: "non-executable-folder", json: true },
    { id: "P7S2-R19", kind: "empty-manifest", json: false },
    { id: "P7S2-R20", kind: "empty-manifest", json: true }
  ] as const)("$id preserves real checker refusal and adds executable first-contact guidance", async ({ kind, json }) => {
    const fixture = projectFixture(kind);
    const files = fs.readdirSync(fixture.project).sort();
    const diagnosis = checkerDiagnosis(fixture.project);
    expect(diagnosis).toMatch(kind === "empty-manifest" ? /omega\.studio\.json lists no entries\./u : /nothing to deploy/iu);
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker", ...(json ? ["--json"] : [])], run.io)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err[0]).toBe(diagnosis);
    expectGuidance(run.err.slice(1).join("\n"));
    expect(observed.reads.mock.calls.some(([file]) => String(file) === fixture.source)).toBe(false);
    expect(observed.writes).not.toHaveBeenCalled();
    for (const spy of observed.mutations) expect(spy).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
    expect(fs.readdirSync(fixture.project).sort()).toEqual(files);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("P7S2-C01 malformed-manifest control keeps its diagnosis without no-entry guidance", async () => {
    const fixture = projectFixture("malformed");
    const diagnosis = checkerDiagnosis(fixture.project);
    const observed = observeFileIo();
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker"], run.io)).toBe(1);
    expect(run.err).toEqual([diagnosis]);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).not.toMatch(/omega deploy frameworks|bridge\.command|omega init/u);
    expect(observed.writes).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("P7S2-C02 unrelated deployer failure keeps rollback reporting even with matching words", async () => {
    const fixture = projectFixture("native");
    const message = "Agent billing did not load (missing_dependency): nothing to deploy in agent data. Revision 2 was removed. Revision 1 is serving again.";
    docker.mockRejectedValueOnce(new LocalDeployError(message));
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker"], run.io)).toBe(1);
    expect(run.err).toEqual([message]);
    expect(run.out.join("\n")).not.toMatch(/\bDeployed\b/u);
    expect(docker).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("P7S2-C03 native success keeps JSON stdout as one unchanged deployment result", async () => {
    const fixture = projectFixture("native");
    const run = capture();
    expect(await deployCommand(["--project", fixture.project, "--local-docker", "--json"], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(JSON.parse(run.out.join("\n"))).toEqual(await docker.mock.results[0]?.value);
    expect(docker).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(fixture.marker)).toBe(false);
  });

  it("P7S2-C04 existing deploy input errors retain exit 1 and empty stdout", async () => {
    const run = capture();
    expect(await deployCommand(["--p7-s2-unknown"], run.io)).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toMatch(/unknown/iu);
    expect(docker).not.toHaveBeenCalled();
  });
});
