// Regression tests for C1276 / C1196: packaged CLI bundle carries the Python bridge runtime
// (`python-bridge/runtimes.js` + `python-bridge/omega_bridge/**/*.py`) and foreign-sources resolves it safely.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverPythonBridge, importedLangGraphAuth, importedLangGraphBridge } from "./foreign-sources.js";

const BUNDLE = fileURLToPath(new URL("../../../cli/dist-bundle/", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function makeLangGraphPythonProject(): string {
  const root = makeTemp("omega-lg-py-");
  writeFileSync(path.join(root, "graph.py"), "graph = None\n");
  writeFileSync(path.join(root, "auth.py"), "auth = None\n");
  writeFileSync(path.join(root, "requirements.txt"), "langgraph>=0.2\n");
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({
    graphs: { agent: "./graph.py:graph" },
    auth: { path: "./auth.py:auth" }
  }));
  return root;
}

function makeBundledRoot(): string {
  const root = makeTemp("omega-bundle-root-");
  mkdirSync(path.join(root, "python-bridge", "omega_bridge", "adapters"), { recursive: true });
  writeFileSync(path.join(root, "python-bridge", "runtimes.js"), "// bundled launcher\n");
  writeFileSync(path.join(root, "python-bridge", "omega_bridge", "bootstrap.py"), "# bootstrap\n");
  writeFileSync(path.join(root, "python-bridge", "omega_bridge", "langgraph_auth.py"), "# auth\n");
  writeFileSync(path.join(root, "python-bridge", "omega_bridge", "adapters", "langgraph.py"), "# langgraph\n");
  return root;
}

describe("Python bridge resolution from packaged CLI bundle (C1276 / C1196)", () => {
  it("resolves python-bridge/runtimes.js and langgraph_auth.py from a bundled CLI runtime root", () => {
    const project = makeLangGraphPythonProject();
    const bundled = makeBundledRoot();

    const imported = importedLangGraphBridge(project, [{ format: "langgraph", path: "./langgraph.json" }], "throw", undefined, [], bundled);
    expect(imported?.selection).toEqual({ config: "./langgraph.json", module: "./graph.py", export: "graph", id: "agent" });
    expect(imported?.bridge.argv).toEqual(["node", path.join(bundled, "python-bridge", "runtimes.js")]);

    const auth = importedLangGraphAuth(project, bundled);
    expect(auth?.worker).toBe(path.join(bundled, "python-bridge", "omega_bridge", "langgraph_auth.py"));

    const plainPy = makeTemp("omega-plain-py-");
    writeFileSync(path.join(plainPy, "agent.py"), "agent = None\n");
    writeFileSync(path.join(plainPy, "requirements.txt"), "langgraph>=0.2\n");
    const discovered = discoverPythonBridge(plainPy, bundled);
    expect(discovered?.argv).toEqual(["node", path.join(bundled, "python-bridge", "runtimes.js")]);
  });

  it("refuses a symlinked python-bridge/runtimes.js escaping the trusted runtime root", () => {
    const project = makeLangGraphPythonProject();
    const outside = makeTemp("omega-outside-");
    writeFileSync(path.join(outside, "evil.js"), "throw new Error('outside');\n");
    const bundled = makeTemp("omega-escaping-bundle-");
    mkdirSync(path.join(bundled, "python-bridge"), { recursive: true });
    symlinkSync(path.join(outside, "evil.js"), path.join(bundled, "python-bridge", "runtimes.js"));

    expect(() => importedLangGraphBridge(project, [{ format: "langgraph", path: "./langgraph.json" }], "throw", undefined, [], bundled))
      .toThrow(/installed Python bridge runtime is missing/i);
  });

  it("gives an actionable error naming the expected paths when the Python bridge is genuinely absent", () => {
    const project = makeLangGraphPythonProject();
    const emptyRoot = makeTemp("omega-empty-root-");
    let caught: unknown;
    try {
      importedLangGraphBridge(project, [{ format: "langgraph", path: "./langgraph.json" }], "throw", undefined, [], emptyRoot);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/installed Python bridge runtime is missing/i);
    expect(message).toContain("python-bridge/runtimes.js");
    expect(message).toContain("@omega/studio-adapter-bridge");
  });

  it("the built CLI bundle ships python-bridge runtime assets (and excludes tests and fixtures)", () => {
    expect(existsSync(path.join(BUNDLE, "package.json")), "build the bundle first: node packages/cli/scripts/bundle.mjs").toBe(true);
    const manifest = JSON.parse(readFileSync(path.join(BUNDLE, "package.json"), "utf8")) as { files?: unknown };
    expect(Array.isArray(manifest.files) && manifest.files.includes("python-bridge")).toBe(true);
    expect(existsSync(path.join(BUNDLE, "python-bridge", "runtimes.js"))).toBe(true);
    expect(existsSync(path.join(BUNDLE, "python-bridge", "omega_bridge", "bootstrap.py"))).toBe(true);
    expect(existsSync(path.join(BUNDLE, "python-bridge", "omega_bridge", "_asgi_launch.py"))).toBe(true);
    expect(existsSync(path.join(BUNDLE, "python-bridge", "omega_bridge", "langgraph_auth.py"))).toBe(true);
    expect(existsSync(path.join(BUNDLE, "python-bridge", "omega_bridge", "adapters", "langgraph.py"))).toBe(true);

    // Must not ship tests, fixtures, or bytecode caches.
    const shippedPyDir = path.join(BUNDLE, "python-bridge", "omega_bridge");
    const topNames = readdirSync(shippedPyDir);
    expect(topNames.some((name) => name.startsWith("test_"))).toBe(false);
    expect(topNames).not.toContain("fixtures");
    expect(topNames).not.toContain("__pycache__");

    // Resolving a LangGraph Python project against the real built dist-bundle succeeds.
    const project = makeLangGraphPythonProject();
    const imported = importedLangGraphBridge(project, [{ format: "langgraph", path: "./langgraph.json" }], "throw", undefined, [], realpathSync(BUNDLE));
    expect(imported?.bridge.argv).toEqual(["node", path.join(realpathSync(BUNDLE), "python-bridge", "runtimes.js")]);
  });
});
