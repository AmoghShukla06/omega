import { mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The life of the `--env-file` DockerSandbox writes for host values that may not travel in the Docker CLI's own
 * environment (sandbox-docker-env.test.ts holds which values go where). Every file operation of the code under test is
 * watched, so a file that others could read for a moment, or a second copy of the values, is seen even when it is put
 * right or removed before the Docker CLI runs.
 */
const watched = vi.hoisted(() => ({
  after: undefined as undefined | ((operation: string, paths: readonly string[]) => Promise<void>),
}));
vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual<Record<string, unknown>>();
  const watchedModule: Record<string, unknown> = { ...actual };
  for (const operation of [
    "appendFile",
    "chmod",
    "copyFile",
    "cp",
    "link",
    "mkdir",
    "mkdtemp",
    "open",
    "rename",
    "symlink",
    "writeFile",
  ]) {
    const original = actual[operation] as (...args: unknown[]) => Promise<unknown>;
    watchedModule[operation] = async (...args: unknown[]): Promise<unknown> => {
      const result = await original(...args);
      await watched.after?.(
        operation,
        args.filter((arg): arg is string => typeof arg === "string" && path.isAbsolute(arg)),
      );
      return result;
    };
  }
  return { ...watchedModule, default: watchedModule };
});

const { DockerSandbox, LocalSandbox } = await import("./sandbox.js");

const NAME = "DOCKER_OMEGA_ENV_FILE_TEST";
const VALUE = "env-file-host-value";
const PROVIDER_CREDENTIALS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
const CREDENTIAL_VALUE = "not-a-real-credential";
const saved: Record<string, string | undefined> = {};
let temporary: string;

beforeAll(async () => {
  // A temp folder of this file's own, so everything in it comes from the code under test.
  temporary = await realpath(await mkdtemp(path.join(tmpdir(), "docker-env-file-test-")));
  for (const key of ["TMPDIR", NAME, ...PROVIDER_CREDENTIALS]) saved[key] = process.env[key];
  process.env["TMPDIR"] = temporary;
  process.env[NAME] = VALUE;
  for (const key of PROVIDER_CREDENTIALS) process.env[key] = CREDENTIAL_VALUE;
});
afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(temporary, { recursive: true, force: true });
});

const permissions = async (target: string): Promise<number> => (await stat(target)).mode & 0o777;
/** Every file below `folder` whose text holds the host value. */
async function holding(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  const texts = await Promise.all(
    files.map(async (file) => ({ file, text: await readFile(file, "utf8") })),
  );
  return texts.filter(({ text }) => text.includes(VALUE)).map(({ file }) => file);
}

interface Create {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly envFile: string | undefined;
  readonly text: string | undefined;
  /** The files that held the host value while the Docker CLI ran. */
  readonly copies: readonly string[];
}
interface Seen {
  readonly operation: string;
  readonly file: string;
  readonly mode: number;
  readonly folderMode: number;
}
const seen: Seen[] = [];
beforeEach(() => {
  seen.length = 0;
});

/** One Docker run stopped at `docker create`, which answers with a failure or, with `throws`, rejects. */
async function createOnce(policy: Record<string, unknown>, throws = false): Promise<Create> {
  const root = await mkdtemp(path.join(temporary, "root-"));
  const original = LocalSandbox.prototype.run;
  let create: Create | undefined;
  watched.after = async (operation, paths) => {
    for (const target of paths) {
      const text = await readFile(target, "utf8").catch(() => "");
      if (text.includes(VALUE))
        seen.push({
          operation,
          file: target,
          mode: await permissions(target),
          folderMode: await permissions(path.dirname(target)),
        });
    }
  };
  LocalSandbox.prototype.run = async function answerDockerCli(command) {
    const args = command.args ?? [];
    const answer = (exitCode: number, stdout = "", stderr = "") => ({
      exitCode,
      stdout,
      stderr,
      timedOut: false,
    });
    if (args[0] === "info") return answer(0, "[]");
    if (args[0] === "create") {
      const envFile = args.includes("--env-file")
        ? args[args.indexOf("--env-file") + 1]
        : undefined;
      create = {
        args: [...args],
        env: { ...command.env },
        envFile,
        text: envFile === undefined ? undefined : await readFile(envFile, "utf8"),
        copies: await holding(temporary),
      };
      if (throws) throw new Error("the docker call failed");
      return answer(1, "", "stop");
    }
    if (args[0] === "container" && args[1] === "inspect") return answer(1, "", "No such container");
    if (args[0] === "container" && args[1] === "ls") return answer(0);
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  try {
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      network: "none",
      ...policy,
      dockerExecutable: process.execPath,
    } as never);
    await sandbox.run({ command: "sh", args: ["-c", "true"] }).catch(() => undefined);
  } finally {
    LocalSandbox.prototype.run = original;
    watched.after = undefined;
    await rm(root, { recursive: true, force: true });
  }
  if (create === undefined) throw new Error("docker create was not reached");
  return create;
}

describe("the env file DockerSandbox writes for one docker create", () => {
  for (const [outcome, throws] of [
    ["answers", false],
    ["throws", true],
  ] as const) {
    it(`is the only copy of the values and is gone afterwards when the docker call ${outcome}`, async () => {
      const create = await createOnce({ secretEnv: [NAME] }, throws);
      expect(create.text).toBe(`${NAME}=${VALUE}\n`);
      expect(create.copies).toEqual([create.envFile]);
      expect(await holding(temporary)).toEqual([]);
      await expect(stat(path.dirname(create.envFile!))).rejects.toThrow("ENOENT");
    });
  }

  it("is never readable by others, not even for a moment, and is written in one place", async () => {
    // With no umask, a mode the code does not ask for itself shows.
    const umask = process.umask(0);
    let create: Create;
    try {
      create = await createOnce({ secretEnv: [NAME] });
    } finally {
      process.umask(umask);
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const step of seen)
      expect(step).toEqual({
        operation: step.operation,
        file: create.envFile,
        mode: 0o600,
        folderMode: 0o700,
      });
  });

  it("is in a folder with an unpredictable name in the temp directory, not in the working directory", async () => {
    const names: string[] = [];
    for (let run = 0; run < 16; run += 1) {
      const folder = path.dirname((await createOnce({ secretEnv: [NAME] })).envFile!);
      expect(path.dirname(folder)).toBe(temporary);
      expect(path.relative(process.cwd(), folder).startsWith("..")).toBe(true);
      names.push(/^omega-docker-env-([0-9a-f]{24})$/u.exec(path.basename(folder))?.[1] ?? "");
    }
    expect(new Set(names).size).toBe(16);
    // A process id, a date or a counter leaves some digit the same in every name; a random one does so once in 10^16 runs.
    const fixed = Array.from({ length: 24 }, (_, digit) => digit).filter(
      (digit) => new Set(names.map((name) => name[digit])).size === 1,
    );
    expect(fixed).toEqual([]);
  });

  it("inheritEnv passes on no provider credential, by name or value, unless secretEnv names it", async () => {
    const inherited = await createOnce({ inheritEnv: true });
    const everything = [
      ...inherited.args,
      ...Object.entries(inherited.env).flat(),
      inherited.text ?? "",
    ].join("\n");
    expect(everything).toContain(NAME);
    for (const hidden of [...PROVIDER_CREDENTIALS, CREDENTIAL_VALUE])
      expect(everything).not.toContain(hidden);
    const named = await createOnce({ inheritEnv: true, secretEnv: [PROVIDER_CREDENTIALS[0]] });
    expect(named.env[PROVIDER_CREDENTIALS[0]!]).toBe(CREDENTIAL_VALUE);
    expect(named.args.some((arg) => arg.includes(CREDENTIAL_VALUE))).toBe(false);
  });
});
