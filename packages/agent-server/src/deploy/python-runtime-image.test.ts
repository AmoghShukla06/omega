// Verify Python bridge launcher paths in runtimes built from the packed CLI (@future-agi/omega) vs checkout.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { nodeBridgeRuntimeEntry, pythonBridgeRuntimeEntry, runtimeDockerfile } from "./dockerfile.js";
import { stageRuntimeContext } from "./runtime-image.js";
import { stageRuntime, type RuntimeSource } from "./runtime-source.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function put(file: string, content = "export {};\n"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

describe("Python bridge launcher path in packed CLI vs checkout runtimes", () => {
  it("maps checkout vs packed-CLI launcher paths cleanly", () => {
    expect(pythonBridgeRuntimeEntry("checkout")).toBe("node_modules/@omega/studio-adapter-bridge/dist/runtimes.js");
    expect(pythonBridgeRuntimeEntry("package")).toBe("python-bridge/runtimes.js");
    expect(nodeBridgeRuntimeEntry("checkout")).toBe("node_modules/@omega/studio-adapter-bridge/dist/node_runtime/runtime.mjs");
    expect(nodeBridgeRuntimeEntry("package")).toBe("node_runtime/runtime.mjs");
  });

  it("stages a packed @future-agi/omega CLI layout with /srv/omega/python-bridge/runtimes.js and wires omega-bridge-python", async () => {
    const pkgRoot = makeTempDir("omega-packed-cli-1719-");
    put(path.join(pkgRoot, "package.json"), JSON.stringify({
      name: "@future-agi/omega",
      version: "1.0.2",
      bin: { omega: "omega-launch.cjs" },
      files: ["omega-launch.cjs", "python-bridge", "node_runtime"]
    }));
    put(path.join(pkgRoot, "omega-launch.cjs"), "#!/usr/bin/env node\n");
    put(path.join(pkgRoot, "python-bridge/runtimes.js"), "// packed Python bridge launcher\n");
    put(path.join(pkgRoot, "python-bridge/omega_bridge/bootstrap.py"), "# bootstrap\n");
    put(path.join(pkgRoot, "node_runtime/runtime.mjs"), "export {};\n");
    put(path.join(pkgRoot, "node_runtime/registry.mjs"), "export {};\n");

    const source: RuntimeSource = {
      kind: "package",
      root: pkgRoot,
      name: "@future-agi/omega",
      version: "1.0.2",
      bin: "omega-launch.cjs"
    };
    const stagedTarget = path.join(makeTempDir("omega-stage-direct-"), "omega");
    const anchor = pathToFileURL(path.join(pkgRoot, "omega-launch.cjs"));
    await stageRuntime(source, stagedTarget, anchor);

    // Packed CLI runtime puts the Python launcher at python-bridge/runtimes.js (checkout-only node_modules/@omega/... is absent).
    expect(existsSync(path.join(stagedTarget, "python-bridge/runtimes.js"))).toBe(true);
    expect(existsSync(path.join(stagedTarget, "python-bridge/omega_bridge/bootstrap.py"))).toBe(true);
    expect(existsSync(path.join(stagedTarget, "node_modules/@omega/studio-adapter-bridge/dist/runtimes.js"))).toBe(false);

    // Generated Dockerfile for a packed CLI runtime binds /usr/local/bin/omega-bridge-python to /srv/omega/python-bridge/runtimes.js.
    const df = runtimeDockerfile({
      baseImage: "node:22-bookworm-slim",
      entry: "omega-launch.cjs",
      source: "package",
      hasNodeBridge: true,
      hasPythonBridge: true
    });
    expect(df).toContain('exec node /srv/omega/python-bridge/runtimes.js "$@"');
    expect(df).toContain("/usr/local/bin/omega-bridge-python");
    expect(df).toContain('exec node /srv/omega/node_runtime/runtime.mjs "$@"');
    expect(df).toContain("/usr/local/bin/omega-bridge-node");

    // Checkout runtime binds /srv/omega/node_modules/@omega/studio-adapter-bridge/dist/runtimes.js instead.
    const checkoutDf = runtimeDockerfile({
      baseImage: "node:22-bookworm-slim",
      entry: "dist/index.js",
      source: "checkout",
      hasNodeBridge: true,
      hasPythonBridge: true
    });
    expect(checkoutDf).toContain('exec node /srv/omega/node_modules/@omega/studio-adapter-bridge/dist/runtimes.js "$@"');
    expect(checkoutDf).toContain("/usr/local/bin/omega-bridge-python");

    // Ensure stageRuntimeContext export stays wired with the same helper.
    expect(typeof stageRuntimeContext).toBe("function");
  });
});
