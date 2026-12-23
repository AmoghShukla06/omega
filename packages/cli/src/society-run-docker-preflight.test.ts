/**
 * `omega society run --route tree` with Docker: what is checked before any model call. `docker` is a script in a
 * private folder that is alone on the run's PATH; no real Docker is used.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelResponse } from "@omega/core";
import { runSocietyRunSubcommand } from "./society-run-command.js";

let home: string;
let bin: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-docker-"));
  bin = path.join(home, "bin");
  await mkdir(bin);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/** A `docker` that logs its arguments and runs `body` (shell lines with `$1`, `$2` as docker's own arguments). */
async function fakeDocker(body: string): Promise<void> {
  const file = path.join(bin, "docker");
  await writeFile(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${path.join(home, "docker.log")}'\n${body}\n`,
    "utf8",
  );
  await chmod(file, 0o755);
}
const dockerLog = async (): Promise<string[]> =>
  (await readFile(path.join(home, "docker.log"), "utf8").catch(() => ""))
    .split("\n")
    .filter((line) => line !== "");

async function run(args: readonly string[]) {
  let out = "";
  let err = "";
  let calls = 0;
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      calls += 1;
      return {
        content: "A full answer in prose.",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  };
  const code = await runSocietyRunSubcommand(
    ["--goal", "Say hi", "--route", "tree", "--model", "x:y", ...args],
    {
      stdout: {
        write: (chunk: string) => {
          out += chunk;
          return true;
        },
      },
      stderr: {
        write: (chunk: string) => {
          err += chunk;
          return true;
        },
      },
      env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home, PATH: bin },
      resolveModel: async () => ({ ok: true, provider }),
      workspaceRoot: home,
      isTty: false,
    },
  );
  return { code, out, err, calls };
}

describe.skipIf(process.platform === "win32")(
  "omega society run --sandbox docker checks Docker first",
  { timeout: 60_000 },
  () => {
    it("with no docker command it exits 2 before any model call, says what to do, and prints JSON with --json", async () => {
      const result = await run(["--sandbox", "docker", "--json"]);
      expect(result.code).toBe(2);
      expect(result.calls).toBe(0);
      const { deliverable, error } = JSON.parse(result.out) as {
        deliverable: boolean;
        error: string;
      };
      expect(deliverable).toBe(false);
      expect(error).toMatch(
        /no docker command on your PATH\. Install Docker and start it, or use --sandbox auto .* or --sandbox local\.$/u,
      );
      expect(result.err).toBe(`society run: ${error}\n`);
    });

    it("with a daemon that does not answer it exits 2 before any model call, with Docker's own reason", async () => {
      await fakeDocker(
        'echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock." >&2; exit 1',
      );
      const result = await run(["--sandbox", "docker"]);
      expect(result.code).toBe(2);
      expect(result.calls).toBe(0);
      expect(result.out).toBe("");
      expect(result.err).toContain(
        "it does not answer (Cannot connect to the Docker daemon at unix:///var/run/docker.sock.). Start Docker, or use --sandbox auto",
      );
    });

    it("control: --sandbox local asks Docker nothing and runs", async () => {
      await fakeDocker("exit 1");
      const result = await run(["--sandbox", "local"]);
      expect(result.code, result.err).toBe(0);
      expect(result.calls).toBeGreaterThan(0);
      expect(await dockerLog()).toEqual([]);
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "omega society run --docker-image checks the image first",
  { timeout: 60_000 },
  () => {
    const IMAGE = "registry.invalid/no-such-image:1";
    const args = ["--sandbox", "docker", "--docker-image", IMAGE] as const;
    const daemon = 'if [ "$1" = info ]; then echo 27.0.0; exit 0; fi';

    it("an image that is not here and cannot be pulled is refused with Docker's reason, before any model call", async () => {
      await fakeDocker(
        `${daemon}\necho "Error response from daemon: pull access denied for no-such-image" >&2; exit 1`,
      );
      const result = await run([...args, "--json"]);
      expect(result.code).toBe(2);
      expect(result.calls).toBe(0);
      const { error } = JSON.parse(result.out) as { error: string };
      expect(error).toContain(
        `Docker cannot get the image "${IMAGE}" (Error response from daemon: pull access denied for no-such-image).`,
      );
      expect((await dockerLog()).at(-1)).toBe(`pull --quiet ${IMAGE}`);
    });

    it("an image that is here is not pulled, and the run goes on", async () => {
      await fakeDocker(
        `${daemon}\n[ "$1 $2" = "image inspect" ] && echo sha256:0 && exit 0\nexit 1`,
      );
      vi.stubEnv("PATH", bin + path.delimiter + (process.env.PATH ?? ""));
      const result = await run(args);
      expect(result.calls, result.err).toBeGreaterThan(0);
      expect(result.code, result.err).toBe(0);
      expect((await dockerLog()).some((line) => line.startsWith("pull"))).toBe(false);
    });

    it("a value that is not an image name is refused and never reaches docker's command line", async () => {
      await fakeDocker(`${daemon}\nexit 1`);
      const result = await run(["--sandbox", "docker", "--docker-image", "--json"]);
      expect(result.code).toBe(2);
      expect(result.calls).toBe(0);
      expect(result.err).toContain(
        '--docker-image needs an image name, such as python:3.12-slim, not "--json".',
      );
      expect((await dockerLog()).filter((line) => !line.startsWith("info"))).toEqual([]);
    });
  },
);
