// Cloud-only integration: genuine pinned LangGraph SDK, real Node children, and the actual
// StudioWorkerHost -> protected-entries -> protected-project-loader bridge consumer. No mocks.
// ROW13_SDK_PROJECT optionally names the existing immutable zero-wrap image's project folder.
// Missing built runtime/SDK is a harness error, never a skip or a graph-selection RED.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeProcess } from "@omega/studio-adapter-bridge";
import { discoverStudioProject } from "../project/manifest.js";
import { readForeignSources } from "../project/foreign-sources.js";
import { StudioWorkerHost } from "./host.js";

const installedRuntime = fileURLToPath(new URL("../../../studio-adapter-bridge/dist/node_runtime/runtime.mjs", import.meta.url));
const explicitSdkProject = process.env.ROW13_SDK_PROJECT;
const sdkProject = explicitSdkProject ?? fileURLToPath(new URL("../../../bridge-runtime-node/fixtures/langgraph-js-zero-wrap/project", import.meta.url));
// An explicit ROW13_SDK_PROJECT always runs (and fails loudly); without it the suite runs only if the pinned SDK resolves
// from the zero-wrap fixture's own install. A workspace package's LangGraph peer, reachable through pnpm's NODE_PATH, is
// not that image and does not start the suite.
const sdkReady = explicitSdkProject !== undefined || (() => {
  try {
    const resolved = realpathSync(createRequire(path.join(sdkProject, "package.json")).resolve("@langchain/langgraph/package.json"));
    const inside = path.relative(realpathSync(path.dirname(sdkProject)), resolved);
    return inside !== "" && !inside.startsWith("..") && !path.isAbsolute(inside);
  }
  catch { return false; }
})();
const NOT_RUN_REASON = "NOT_RUN: ROW13_SDK_PROJECT is unset and the pinned @langchain/langgraph image project is not installed; this cloud integration needs that image";
if (!sdkReady) console.info(NOT_RUN_REASON);
const roots: string[] = [], processes: BridgeProcess[] = [], hosts: StudioWorkerHost[] = [];
beforeAll(() => {
  if (!sdkReady) return;
  expect(existsSync(installedRuntime), "build the actual installed Node runtime in the cloud before this suite").toBe(true);
  const require = createRequire(path.join(sdkProject, "package.json"));
  for (const [name, version] of [["@langchain/langgraph", "1.7.4"], ["@langchain/core", "1.4.1"]]) {
    const metadata = JSON.parse(readFileSync(require.resolve(`${name}/package.json`), "utf8"));
    expect(metadata.version, "reuse the bound native SDK image; do not replace SDK pins").toBe(version);
  }
});
afterEach(async () => {
  try {
    for (const host of hosts.splice(0)) await host.close();
  } finally {
    for (const child of processes.splice(0)) { child.stop(); await child.exited; }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
});
function project(extended = true) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-selected-native-")));
  roots.push(root);
  const require = createRequire(path.join(sdkProject, "package.json"));
  mkdirSync(path.join(root, "node_modules/@langchain"), { recursive: true });
  for (const name of ["langgraph", "core"]) {
    const installed = realpathSync(path.dirname(require.resolve(`@langchain/${name}/package.json`)));
    symlinkSync(installed, path.join(root, "node_modules/@langchain", name), "dir");
  }
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  // This is a real MessagesAnnotation graph. The only outputs are native AIMessage objects;
  // there is no model, provider HTTP shim, fake compiled graph, or callable success wrapper.
  writeFileSync(path.join(root, "agent.mjs"), `
import { StateGraph, MessagesAnnotation, CompiledStateGraph, MemorySaver, START, END } from '@langchain/langgraph';
import { AIMessage } from '@langchain/core/messages';
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(new URL('./imported', import.meta.url), 'ordinary module evaluation');
function graph(label, options = {}) {
  return new StateGraph(MessagesAnnotation)
    .addNode('answer', () => {
      appendFileSync(new URL('./ran', import.meta.url), label + '\\n');
      return { messages: [new AIMessage(label)] };
    })
    .addEdge(START, 'answer').addEdge('answer', END).compile(options);
}
export const selected = graph('SELECTED');
if (!(selected instanceof CompiledStateGraph)) throw Error('real SDK identity required');
${extended ? `export const aAlias = selected;
export default graph('DEFAULT');
export const unselectedCheckpointed = graph('UNSELECTED', { checkpointer: new MemorySaver() });
export const impostor = { invoke() { throw Error('must not invoke impostor'); }, stream() { throw Error('must not stream impostor'); } };
export function factory() {
  writeFileSync(new URL('./factory-called', import.meta.url), 'unexpected');
  return selected;
}` : ""}
`);
  return root;
}
function imported(root: string, exported = "selected") {
  const config = path.join(root, "langgraph.json");
  writeFileSync(config, JSON.stringify({ graphs: { publicAlias: `./agent.mjs:${exported}` } }));
  // Same pure metadata constructor used by deployImportCommand; the CLI suite tests the command itself.
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify(readForeignSources(config).manifest));
}
function environment(root: string) {
  return { PATH: path.dirname(process.execPath), HOME: root, TMPDIR: root, LANG: "C", LC_ALL: "C" };
}
async function child(root: string, args: string[]) {
  const dataRoot = path.join(root, ".bridge-data");
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const started = await startBridge({
    source: { id: "selector-test", module: "selector-test", argv: [process.execPath, installedRuntime, ...args], cwd: root, env: [] },
    root, dataRoot, environment: environment(root), timeoutMs: 15_000
  });
  expect(started.ok, "actual installed child must answer describe; startup failure is not intended RED").toBe(true);
  if (!started.ok) throw new Error("Native child harness failed to start");
  processes.push(started.process);
  return started;
}
async function runOnly(started: Awaited<ReturnType<typeof child>>, id: string, expected: string) {
  expect(started.description.entries.map(entry => entry.id)).toEqual([id]);
  expect(started.description.entries[0]).toMatchObject({ framework: "@langchain/langgraph", state: "replay", interrupts: false });
  expect(started.description.entries[0]).not.toHaveProperty("loadError");
  const fixture = bridgeEntryKind.load(started.values[0]).fixture;
  const result = await fixture.app.runWorkflow(fixture.workflow, "probe");
  expect(result).toMatchObject({ status: "succeeded", output: expected, workflowId: id });
}

describe.skipIf(!sdkReady)("native imported LangGraph selection", () => {
  it("R13-N01 real protected worker runs the imported public ID and exact nondefault export", async () => {
    const root = project();
    imported(root);
    const before = readFileSync(path.join(root, "omega.studio.json"), "utf8");
    // Keep the baseline failure a named activation assertion, not a worker-start exception.
    expect(discoverStudioProject(root).bridges, "imported selection must reach source.bridges").toHaveLength(1);
    expect(existsSync(path.join(root, "imported"))).toBe(false);
    const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root,
      startupMode: "serve", env: environment(root), typescript: { loader: "none", execArgv: [] }, contentLane: false });
    hosts.push(host);
    expect(host.project.entries.map(entry => entry.id)).toEqual(["publicAlias"]);
    const selected = host.project.entries[0]!;
    expect(selected).toMatchObject({ kind: "bridge", framework: "@langchain/langgraph", state: "replay" });
    expect(selected.loadError).toBeUndefined();
    expect(selected.body?.fixture).toBeDefined();
    const fixture = selected.body!.fixture!;
    expect(fixture.app).toBeDefined();
    const output = await fixture.app!.runWorkflow(fixture.workflow, "probe");
    expect(output).toMatchObject({ status: "succeeded", workflowId: "publicAlias", output: "SELECTED" });
    expect(readFileSync(path.join(root, "ran"), "utf8")).toBe("SELECTED\n");
    expect(existsSync(path.join(root, "imported"))).toBe(true); // Same-module top-level evaluation is allowed.
    expect(readFileSync(path.join(root, "omega.studio.json"), "utf8")).toBe(before);
  }, 90_000);

  it("R13-N02 fixed selector preserves exact export despite earlier alias and unselected checkpointed graph", async () => {
    const root = project();
    const started = await child(root, ["--langgraph", "publicAlias", "./agent.mjs", "selected"]);
    await runOnly(started, "publicAlias", "SELECTED");
    expect(readFileSync(path.join(root, "ran"), "utf8")).toBe("SELECTED\n");
    expect(existsSync(path.join(root, "factory-called"))).toBe(false);
  }, 30_000);

  it("R13-N03 missing explicit export is configured-ID export_not_found with no default fallback", async () => {
    const root = project();
    const started = await child(root, ["--langgraph", "publicAlias", "./agent.mjs", "missingSelected"]);
    expect(started.description.entries.map(entry => entry.id)).toEqual(["publicAlias"]);
    expect(started.description.entries[0]).toMatchObject({ loadError: { code: "export_not_found" } });
    expect(existsSync(path.join(root, "ran"))).toBe(false);
  }, 30_000);

  for (const [id, exported] of [["R13-N04", "impostor"], ["R13-N05", "factory"]] as const) {
    it(`${id} rejects selected ${exported} instead of substituting the genuine default`, async () => {
      const root = project();
      const started = await child(root, ["--langgraph", "publicAlias", "./agent.mjs", exported]);
      expect(started.description.entries.map(entry => entry.id)).toEqual(["publicAlias"]);
      expect(started.description.entries[0]).toMatchObject({ loadError: { code: "kind_mismatch" } });
      expect(existsSync(path.join(root, "ran"))).toBe(false);
      expect(existsSync(path.join(root, "factory-called"))).toBe(false);
    }, 30_000);
  }

  it("R13-N06 an explicitly selected default remains distinct from the named selected graph", async () => {
    const root = project();
    const started = await child(root, ["--langgraph", "publicDefault", "./agent.mjs", "default"]);
    await runOnly(started, "publicDefault", "DEFAULT");
    expect(readFileSync(path.join(root, "ran"), "utf8")).toBe("DEFAULT\n");
  }, 30_000);

  it("R13-N07 public alias cannot launder an invalid original module-derived entry ID", async () => {
    const root = project(false);
    writeFileSync(path.join(root, "bad name.mjs"), readFileSync(path.join(root, "agent.mjs")));
    const started = await child(root, ["--langgraph", "publicAlias", "./bad name.mjs", "selected"]);
    expect(started.description.entries.map(entry => entry.id)).toEqual(["publicAlias"]);
    expect(started.description.entries[0]).toHaveProperty("loadError");
    expect(existsSync(path.join(root, "ran"))).toBe(false);
  }, 30_000);

  it("R13-CN01 existing no-target discovery runs the genuine compiled SDK graph", async () => {
    const root = project(false);
    const started = await child(root, []);
    await runOnly(started, "agent.selected", "SELECTED");
    expect(readFileSync(path.join(root, "ran"), "utf8")).toBe("SELECTED\n");
  }, 30_000);

  it("R13-CN02 existing explicit callable mode still runs agent rather than the native adapter", async () => {
    const root = project(false);
    writeFileSync(path.join(root, "callable.mjs"), "export function invoke(body) { return 'CALLABLE:' + body.input; }\n");
    const started = await child(root, ["./callable.mjs:invoke"]);
    expect(started.description.entries.map(entry => entry.id)).toEqual(["agent"]);
    expect(started.description.entries[0]).not.toHaveProperty("loadError");
    const fixture = bridgeEntryKind.load(started.values[0]).fixture;
    expect(await fixture.app.runWorkflow(fixture.workflow, "probe")).toMatchObject({ status: "succeeded", output: "CALLABLE:probe" });
    expect(existsSync(path.join(root, "imported"))).toBe(false);
  }, 30_000);
});
