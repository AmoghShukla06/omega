import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { sandboxExecFromProvider } from "./sandbox-provider-exec.js";

/**
 * Desktop UX round 12: the first-run build prints no workspace path, says why the esbuild notice is safe, and the
 * container-provider refusal is short.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const script = path.join(root, "scripts", "build-computer-use.sh");
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-r12-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("desktop UX round 12 item 1: the documented build command is silent", () => {
  const SILENT = "pnpm -s build:computer-use";
  const places = [
    "docs/public-docs/integrations/tools/computer-use-options.md",
    "docker/computer-use/build.sh",
    "scripts/build-computer-use.sh",
    "examples/docs/integrations/tools/computer-use/machine-desktop.ts",
    "examples/docs/integrations/tools/computer-use/machine-desktop-advanced.ts",
    "examples/docs/integrations/tools/computer-use/machine-desktop-errors.ts",
    "examples/docs/integrations/tools/computer-use/machine-desktop-wait.ts",
  ];

  it("every place that shows the command uses the silent form", () => {
    for (const place of places) {
      const text = read(place);
      expect(text.replace(/pnpm -s build:computer-use/gu, "")).not.toMatch(/pnpm\s+build:computer-use/u);
    }
  });

  it("the docs show the silent command in the build block", () => {
    const docs = read(places[0]!);
    expect(docs).toContain(`${SILENT}\nsh docker/computer-use/build.sh`);
  });

  it("the plain pnpm build:computer-use still works: the package script is unchanged", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:computer-use"]).toBe("sh scripts/build-computer-use.sh");
  });
});

describe("desktop UX round 12 item 2: a note about the esbuild notice", () => {
  const NOTE = "Note: pnpm's 'Ignored build scripts: esbuild' message is safe to ignore; esbuild ships a prebuilt binary.";
  let counter = 0;

  /** A stub tree whose pnpm succeeds at once; `esbuild` maps a package directory to the content of its bin/esbuild. */
  function run(esbuild: Record<string, string | null>) {
    counter += 1;
    const cwd = mkdtempSync(path.join(scratch, `tree${counter}-`));
    for (const [pkg, content] of Object.entries(esbuild)) {
      const dir = path.join(cwd, "node_modules", ".pnpm", pkg, "node_modules", "esbuild", "bin");
      mkdirSync(dir, { recursive: true });
      if (content !== null) writeFileSync(path.join(dir, "esbuild"), content);
    }
    const bin = mkdtempSync(path.join(scratch, `bin${counter}-`));
    writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "pnpm"), 0o755);
    const tmp = mkdtempSync(path.join(scratch, `tmp${counter}-`));
    const result = spawnSync("sh", [script], { cwd, encoding: "utf8", env: { ...process.env, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH ?? ""}` } });
    return `${result.stdout}${result.stderr}`;
  }
  const count = (text: string) => text.split(NOTE).length - 1;
  const STUB = "#!/usr/bin/env node\nrequire('../install.js')\n";

  it("prints the note once when esbuild's postinstall did not run, right after the build line", () => {
    const out = run({ "esbuild@0.25.12": STUB });
    expect(count(out)).toBe(1);
    expect(out.indexOf(NOTE)).toBeGreaterThan(out.indexOf("Building the computer-use provider"));
    expect(out.indexOf("Building the computer-use provider")).toBe(0);
  });

  it("prints it once even with several esbuild versions", () => {
    expect(count(run({ "esbuild@0.24.2": STUB, "esbuild@0.25.12": STUB, "esbuild@0.28.0": null }))).toBe(1);
  });

  it("prints it when the esbuild binary is absent", () => {
    expect(count(run({ "esbuild@0.25.12": null }))).toBe(1);
  });

  it("prints nothing when every esbuild binary is in place", () => {
    expect(count(run({ "esbuild@0.25.12": "\u007fELF\u0002\u0001\u0001" }))).toBe(0);
  });

  it("prints nothing when the tree has no esbuild", () => {
    expect(count(run({}))).toBe(0);
    expect(count(run({ "typescript@5.9.3": STUB }))).toBe(0);
  });
});

describe("desktop UX round 12 item 3: a shorter container-provider refusal", () => {
  const refusal = (): Error & { reason?: string } => {
    try { sandboxExecFromProvider({ kind: "container" } as never, {} as never); } catch (cause) { return cause as Error & { reason?: string }; }
    throw new Error("expected a refusal");
  };

  it("is at most two short sentences that name the call to use", () => {
    const { message } = refusal();
    const sentences = message.split(/(?<=\.)\s+/u);
    expect(sentences.length).toBeLessThanOrEqual(2);
    expect(message.length).toBeLessThanOrEqual(200);
    expect(message).toMatch(/^Use createMachineDesktop\b/u);
    expect(message).toContain("await createMachineDesktop()");
    expect(message).toMatch(/new container for each command/u);
  });

  it("keeps the reason", () => {
    expect(refusal().reason).toBe("provider_cannot_host_desktop");
  });
});
