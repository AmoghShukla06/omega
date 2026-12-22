// The Docker helper discovers PATH by default, skipping a `docker` inside the root; construction
// starts no container.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { containerSandbox } from "./run-commands-in-a-sandbox.ts";

test("containerSandbox discovers Docker on PATH and retains an explicit override", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docker-path-")));
  const root = join(dir, "workspace");
  const bin = join(dir, "bin");
  const before = process.env.PATH;
  try {
    mkdirSync(root);
    mkdirSync(bin);
    const docker = join(bin, "docker");
    writeFileSync(docker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(root, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PATH = `${root}:${bin}`;
    const discovered = containerSandbox(root);
    assert.equal(Reflect.get(discovered, "dockerExecutable").path, docker);
    assert.equal(Object.hasOwn(Reflect.get(discovered, "policy"), "dockerExecutable"), false);
    const explicit = containerSandbox(root, "/opt/omega-docs/docker");
    assert.equal(Reflect.get(explicit, "dockerExecutable").path, "/opt/omega-docs/docker");
  } finally {
    if (before === undefined) delete process.env.PATH;
    else process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
