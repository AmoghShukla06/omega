import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ASGI_LAUNCHER_MISSING_MESSAGE, resolveAsgiLauncher } from "./asgi.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

describe("resolveAsgiLauncher", () => {
  it("resolves python-bridge/omega_bridge/_asgi_launch.py from a packaged CLI bundle root and from a code-split chunk", () => {
    const bundle = makeTemp("omega-asgi-bundle-");
    mkdirSync(path.join(bundle, "chunks"), { recursive: true });
    mkdirSync(path.join(bundle, "python-bridge", "omega_bridge"), { recursive: true });
    writeFileSync(
      path.join(bundle, "package.json"),
      JSON.stringify({ name: "@future-agi/omega", version: "1.9.0" }),
    );
    const rootEntry = path.join(bundle, "omega.mjs");
    const chunkEntry = path.join(bundle, "chunks", "serve-abc123.mjs");
    const launcher = path.join(bundle, "python-bridge", "omega_bridge", "_asgi_launch.py");
    writeFileSync(rootEntry, "export {};\n");
    writeFileSync(chunkEntry, "export {};\n");
    writeFileSync(launcher, "# asgi launcher\n");

    expect(resolveAsgiLauncher(pathToFileURL(rootEntry))).toBe(launcher);
    expect(resolveAsgiLauncher(pathToFileURL(chunkEntry))).toBe(launcher);
  });

  it("resolves a sibling omega_bridge/_asgi_launch.py in a built studio-adapter-bridge package", () => {
    const pkg = makeTemp("omega-asgi-pkg-");
    mkdirSync(path.join(pkg, "dist", "omega_bridge"), { recursive: true });
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "@omega/studio-adapter-bridge", version: "1.9.0" }),
    );
    const distEntry = path.join(pkg, "dist", "asgi.js");
    const launcher = path.join(pkg, "dist", "omega_bridge", "_asgi_launch.py");
    writeFileSync(distEntry, "export {};\n");
    writeFileSync(launcher, "# asgi launcher\n");

    expect(resolveAsgiLauncher(pathToFileURL(distEntry))).toBe(launcher);
  });

  it("resolves node_modules/@omega/studio-adapter-bridge/dist/omega_bridge/_asgi_launch.py in an unbundled install", () => {
    const cli = makeTemp("omega-asgi-unbundled-");
    mkdirSync(path.join(cli, "dist"), { recursive: true });
    mkdirSync(
      path.join(cli, "node_modules", "@omega", "studio-adapter-bridge", "dist", "omega_bridge"),
      { recursive: true },
    );
    writeFileSync(
      path.join(cli, "package.json"),
      JSON.stringify({ name: "@omega/cli", version: "1.9.0" }),
    );
    const entry = path.join(cli, "dist", "index.js");
    const launcher = path.join(
      cli,
      "node_modules",
      "@omega",
      "studio-adapter-bridge",
      "dist",
      "omega_bridge",
      "_asgi_launch.py",
    );
    writeFileSync(entry, "export {};\n");
    writeFileSync(launcher, "# asgi launcher\n");

    expect(resolveAsgiLauncher(pathToFileURL(entry))).toBe(launcher);
  });

  it("refuses a symlinked launcher escaping the trusted installation root", () => {
    const bundle = makeTemp("omega-asgi-escape-");
    const outside = makeTemp("omega-asgi-outside-");
    mkdirSync(path.join(bundle, "python-bridge", "omega_bridge"), { recursive: true });
    writeFileSync(
      path.join(bundle, "package.json"),
      JSON.stringify({ name: "@future-agi/omega", version: "1.9.0" }),
    );
    const entry = path.join(bundle, "omega.mjs");
    writeFileSync(entry, "export {};\n");
    const externalFile = path.join(outside, "evil.py");
    writeFileSync(externalFile, "raise SystemExit(1)\n");
    symlinkSync(
      externalFile,
      path.join(bundle, "python-bridge", "omega_bridge", "_asgi_launch.py"),
    );

    expect(() => resolveAsgiLauncher(pathToFileURL(entry))).toThrow(ASGI_LAUNCHER_MISSING_MESSAGE);
  });

  it("throws an actionable fixed refusal when the ASGI launcher is missing", () => {
    const empty = makeTemp("omega-asgi-empty-");
    writeFileSync(
      path.join(empty, "package.json"),
      JSON.stringify({ name: "@future-agi/omega", version: "1.9.0" }),
    );
    const entry = path.join(empty, "omega.mjs");
    writeFileSync(entry, "export {};\n");

    expect(() => resolveAsgiLauncher(pathToFileURL(entry))).toThrow(ASGI_LAUNCHER_MISSING_MESSAGE);
  });
});
