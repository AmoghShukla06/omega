/**
 * The guard asks about each path once per command: these count filesystem reads, not time, so a busy machine changes
 * nothing. A line of many directory changes or many file names used to read the same directories over and over.
 */
import {
  mkdir,
  mkdtemp,
  realpath as realpathOnDisk,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LONGEST_PATH, pathLookup } from "./path-lookups.js";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";

const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const counted =
    <A extends unknown[], R>(call: (...args: A) => R) =>
    (...args: A): R => {
      reads.count += 1;
      return call(...args);
    };
  return {
    ...real,
    realpath: counted(real.realpath),
    readlink: counted(real.readlink),
    stat: counted(real.stat),
  };
});

describe("pathLookup", () => {
  const failure = (code: string): Error => Object.assign(new Error(code), { code });
  const at = (...parts: string[]): string => path.join(path.sep, ...parts);

  it("asks once per spelling, and keeps a failure too", async () => {
    const ask = vi.fn(async (absolute: string) => {
      if (absolute === at("a")) return "real";
      throw failure("EACCES");
    });
    const lookup = pathLookup(ask);
    expect([await lookup(at("a")), await lookup(at("a"))]).toEqual(["real", "real"]);
    expect([await lookup(at("b")), await lookup(at("b"))]).toEqual([undefined, undefined]);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("asks about nothing below a missing directory, but does below one it could not read", async () => {
    const ask = vi.fn(async (absolute: string) => {
      if (absolute === at("gone")) throw failure("ENOENT");
      if (absolute === at("closed")) throw failure("EACCES");
      return "real";
    });
    const lookup = pathLookup(ask);
    expect([
      await lookup(at("gone")),
      await lookup(at("gone", "a")),
      await lookup(at("gone", "a", "b")),
    ]).toEqual([undefined, undefined, undefined]);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(await lookup(at("goner"))).toBe("real");
    expect([await lookup(at("closed")), await lookup(at("closed", "a"))]).toEqual([
      undefined,
      "real",
    ]);
  });

  it("does not ask about a path too long to open", async () => {
    const ask = vi.fn(async () => "real");
    expect(await pathLookup(ask)(at("a".repeat(LONGEST_PATH)))).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("the guard reads each path once for a command", () => {
  const deep = Array.from({ length: 12 }, (_, k) => `d${k}`);
  const long = Array.from({ length: 12 }, () =>
    "n".repeat(process.platform === "linux" ? 250 : 12),
  );
  let root = "";
  beforeAll(async () => {
    root = await realpathOnDisk(await mkdtemp(path.join(tmpdir(), "omega-path-reads-")));
    await mkdir(path.join(root, ...deep), { recursive: true });
    for (const name of ["keys", "src", ".git"]) await mkdir(path.join(root, name));
    await writeFile(path.join(root, "keys", "value.txt"), "kept value\n");
    await mkdir(path.join(root, ...long), { recursive: true });
    await symlink(path.join(root, "keys"), path.join(root, ...long, "link"));
    await symlink("keys", path.join(root, "link-to-keys"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    reads.count = 0;
  });

  /** Nothing is run, so the Docker program only has to be named: these pass on a machine without one. */
  const noDocker = (): string => path.join(root, "..", "never-created-docker");
  const inspect = async (
    kind: "local" | "docker",
    line: string,
    forbiddenPaths: string[],
  ): Promise<string | undefined> => {
    const antiLeak = { forbiddenPaths, forbiddenNames: [".env"] };
    const sandbox =
      kind === "docker"
        ? new DockerSandbox({ mode: "docker", root, dockerExecutable: noDocker(), antiLeak })
        : new LocalSandbox({
            mode: "local",
            root,
            inheritEnv: false,
            env: { HOME: root },
            antiLeak,
          });
    return (await sandbox.inspectCommand({ command: "bash", args: ["-lc", line] })).refusal;
  };

  const into = deep.map((name) => `cd ${name}`).join(" && ");
  const rounds = Array.from({ length: 20 }, () => "cd src && npm test && cd ..").join(" && ");
  const files = `cd src && rm -f ${Array.from({ length: 400 }, (_, k) => `old/file${k}.ts`).join(" ")}`;
  const behindSeparators = `cd src && tool ${Array.from({ length: 400 }, (_, k) => `x@old/file${k}.ts:1,'old/part${k}'`).join(" ")}`;
  const unchecked =
    /unknown, because the line names more paths or directories than can be checked/u;

  it.each([
    [
      "local",
      "twelve directory changes, then a file",
      `${into} && cat value.txt`,
      3_000,
      unchecked,
    ],
    [
      "docker",
      "twelve directory changes, then a file",
      `${into} && cat value.txt`,
      3_000,
      unchecked,
    ],
    ["local", "twenty visits to one directory", rounds, 300, undefined],
    ["docker", "twenty visits to one directory", rounds, 300, undefined],
    ["local", "four hundred file names", files, 300, undefined],
    ["docker", "four hundred file names", files, 300, undefined],
    ["local", "four hundred names behind separators", behindSeparators, 300, undefined],
    ["docker", "four hundred names behind separators", behindSeparators, 300, undefined],
  ] as const)("%s, %s", async (kind, _name, line, most, refusal) => {
    const refused = await inspect(kind, line, ["keys", ".env", "src/secret.txt"]);
    if (refusal === undefined) expect(refused).toBeUndefined();
    else expect(refused).toMatch(refusal);
    expect(reads.count).toBeLessThan(most);
  });

  it("a git write after twelve directory changes", async () => {
    const refused = await inspect(
      "local",
      `${into}; git -C ${deep.map(() => "..").join("/")} commit -m x`,
      [".git"],
    );
    expect(refused).toMatch(/protected path/u);
    expect(reads.count).toBeLessThan(3_000);
  });

  it.each(["local", "docker"] as const)(
    "%s, a word of 50,000 directories is checked to its end",
    async (kind) => {
      const far = "a/".repeat(50_000);
      expect(await inspect(kind, `cat ${far}x`, ["keys"])).toBeUndefined();
      expect(await inspect(kind, `cat keys/${far}x`, ["keys"])).toMatch(/protected path: keys/u);
      expect(await inspect(kind, `cat link-to-keys/${far}x`, ["keys"])).toMatch(
        /protected path: keys/u,
      );
      expect(reads.count).toBeLessThan(300);
    },
  );

  it.each(["local", "docker"] as const)(
    "%s, a long script after directory changes is not refused for its length",
    async (kind) => {
      const script = "ratio = 1/2 # see a/b/c\n".repeat(700);
      expect(
        await inspect(kind, `cd d0 && cd d1 && cd d2 && python3 -c "${script}"`, ["keys"]),
      ).toBeUndefined();
    },
  );

  it.each(["local", "docker"] as const)(
    "%s, a protected file behind a link at the end of a very long path: refused",
    async (kind) => {
      expect(await inspect(kind, `cat ${long.join("/")}/link/value.txt`, ["keys"])).toMatch(
        /protected path: keys/u,
      );
    },
  );

  it.each(["local", "docker"] as const)(
    "%s, a link made after one command is seen by the next",
    async (kind) => {
      const link = path.join(root, `new-${kind}`);
      expect(await inspect(kind, `cat new-${kind}/value.txt`, ["keys"])).toBeUndefined();
      await symlink("keys", link);
      expect(await inspect(kind, `cat new-${kind}/value.txt`, ["keys"])).toMatch(
        /protected path: keys/u,
      );
    },
  );

  it("a search's rule reads the disk again for each new path", async () => {
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      env: { HOME: root },
      antiLeak: { forbiddenPaths: ["keys"] },
    });
    const protection = await sandbox.searchProtection(".");
    expect(await protection?.protectedPathOf("later/first.txt")).toBeUndefined();
    await symlink("keys", path.join(root, "later"));
    expect(await protection?.protectedPathOf("later/value.txt")).toBe("keys");
  });
});
