/**
 * The guard asks about each path once per command: these count filesystem reads, not time, so a busy machine changes
 * nothing. A line of many directory changes or many file names used to read the same directories over and over.
 */
import { execFileSync } from "node:child_process";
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
import { checkReadingOnce, LONGEST_PATH, type PathReads, pathLookup } from "./path-lookups.js";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { guardShellCommand } from "./shell-line-guard.js";

const reads = vi.hoisted(() => ({
  count: 0,
  /** Runs once, right after `call` has read `at`: the disk changing while a line is checked. */
  afterRead: undefined as { call: string; at: string; then: () => Promise<void> } | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const counted =
    <A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      reads.count += 1;
      try {
        return await call(...args);
      } finally {
        const next = reads.afterRead;
        if (next?.call === name && next.at === args[0]) {
          reads.afterRead = undefined;
          await next.then();
        }
      }
    };
  return {
    ...real,
    realpath: counted("realpath", real.realpath),
    readlink: counted("readlink", real.readlink),
    stat: counted("stat", real.stat),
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

describe("checkReadingOnce", () => {
  const failure = (code: string): Error => Object.assign(new Error(code), { code });
  const at = (...parts: string[]): string => path.join(path.sep, ...parts);
  /** A check that looks `paths` up in order; `disk` answers, and rejects for what is not there. */
  const lookingUp =
    (paths: readonly string[], ask: (absolute: string) => Promise<string>) =>
    async (reading: PathReads): Promise<(string | undefined)[]> => {
      const lookup = reading.lookup(ask);
      const found: (string | undefined)[] = [];
      for (const each of paths) found.push(await lookup(each));
      return found;
    };

  it("reads what is there and the topmost missing paths once more, and keeps the result while nothing changed", async () => {
    const ask = vi.fn(async (absolute: string) => {
      if (absolute === at("here")) return "real";
      throw failure("ENOENT");
    });
    const paths = [at("here"), at("gone", "a", "b"), at("gone", "a"), at("gone"), at("gone", "c")];
    expect(await checkReadingOnce(lookingUp(paths, ask))).toEqual([
      "real",
      ...paths.slice(1).map(() => undefined),
    ]);
    expect(ask.mock.calls.map(([absolute]) => absolute)).toEqual([
      ...paths.slice(0, 4),
      at("here"),
      at("gone"),
    ]);
  });

  it("checks again and asks every time when a missing path is there now, or can no longer be told", async () => {
    for (const now of ["there", "unreadable"]) {
      let asked = 0;
      const ask = async (): Promise<string> => {
        asked += 1;
        if (asked === 1) throw failure("ENOENT");
        if (now === "there") return "real";
        throw failure("EACCES");
      };
      const answer = now === "there" ? "real" : undefined;
      const paths = [at("late"), at("late"), at("late", "a")];
      expect(await checkReadingOnce(lookingUp(paths, ask))).toEqual([answer, answer, answer]);
      expect(asked).toBe(1 + 1 + 3);
    }
  });

  it("checks again when a path that was there leads elsewhere now, is gone, or can no longer be read", async () => {
    for (const now of ["moved", "ENOENT", "EACCES"]) {
      let asked = 0;
      const ask = async (): Promise<string> => {
        asked += 1;
        if (asked === 1) return "real";
        if (now === "moved") return now;
        throw failure(now);
      };
      const answer = now === "moved" ? now : undefined;
      const paths = [at("place"), at("place")];
      expect(await checkReadingOnce(lookingUp(paths, ask))).toEqual([answer, answer]);
      expect(asked).toBe(1 + 1 + 2);
    }
  });

  it("does not read again for a result that refuses", async () => {
    const ask = vi.fn(async () => {
      throw failure("ENOENT");
    });
    await checkReadingOnce(lookingUp([at("gone")], ask), () => true);
    expect(ask).toHaveBeenCalledTimes(1);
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
    reads.afterRead = undefined;
  });

  /** Nothing is run, so the Docker program only has to be named: these pass on a machine without one. */
  const noDocker = (): string => path.join(root, "..", "never-created-docker");
  const sandboxOf = (kind: "local" | "docker", forbiddenPaths: string[]) =>
    kind === "docker"
      ? new DockerSandbox({
          mode: "docker",
          root,
          dockerExecutable: noDocker(),
          antiLeak: { forbiddenPaths, forbiddenNames: [".env"] },
        })
      : new LocalSandbox({
          mode: "local",
          root,
          inheritEnv: false,
          env: { HOME: root },
          antiLeak: { forbiddenPaths, forbiddenNames: [".env"] },
        });
  const inspect = async (
    kind: "local" | "docker",
    line: string,
    forbiddenPaths: string[],
  ): Promise<string | undefined> =>
    (
      await sandboxOf(kind, forbiddenPaths).inspectCommand({
        command: "bash",
        args: ["-lc", line],
      })
    ).refusal;

  const into = deep.map((name) => `cd ${name}`).join(" && ");
  const rounds = Array.from({ length: 20 }, () => "cd src && npm test && cd ..").join(" && ");
  const files = `cd src && rm -f ${Array.from({ length: 400 }, (_, k) => `old/file${k}.ts`).join(" ")}`;
  const behindSeparators = `cd src && tool ${Array.from({ length: 400 }, (_, k) => `x@old/file${k}.ts:1,'old/part${k}'`).join(" ")}`;
  const inline = `cd d0 && cd d1 && cd d2 && python3 -c "${"ratio = 1/2 # see a/b/c\n".repeat(330)}"`; // 8 KB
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
    ["local", "an inline script of 8,000 characters", inline, 300, undefined],
    ["docker", "an inline script of 8,000 characters", inline, 300, undefined],
  ] as const)("%s, %s", async (kind, _name, line, most, refusal) => {
    const refused = await inspect(kind, line, ["keys", ".env", "src/secret.txt"]);
    if (refusal === undefined) expect(refused).toBeUndefined();
    else expect(refused).toMatch(refusal);
    expect(reads.count).toBeLessThan(most);
  });

  it.each(["local", "docker"] as const)(
    "%s, a new file name in a folder 500 deep reads a few of its folders, not each",
    async (kind) => {
      const far = `far-${kind}/${"a/".repeat(500)}`;
      await mkdir(path.join(root, far), { recursive: true });
      expect(await inspect(kind, `touch ${far}new.txt`, ["keys"])).toBeUndefined();
      // In Docker each folder is also asked whether it is a link the container follows, once and once more at the end.
      const links = kind === "docker" ? 2 * 501 : 0;
      expect(reads.count).toBeLessThan(links + 150);
      reads.count = 0;
      const missing = `touch far-${kind}/${"a/".repeat(300)}${"b/".repeat(400)}new.txt`; // the folders end between two steps
      expect(await inspect(kind, missing, ["keys"])).toBeUndefined();
      expect(reads.count).toBeLessThan(links + 150);
      const link = path.join(root, far, "link");
      await symlink(path.join(root, "keys"), link);
      expect(await inspect(kind, `touch ${far}link/${"b/".repeat(20)}new.txt`, ["keys"])).toMatch(
        /protected path: keys/u,
      );
    },
  );

  // The guard looks for the first missing folder in steps, so below one that cannot be opened nothing may be found.
  it.each([
    ["a link to a folder", (at: string) => symlink(path.join(root, "src"), at), true],
    ["a link that leads nowhere", (at: string) => symlink("nowhere", at), false],
    ["a link to itself", (at: string) => symlink("here", at), false],
    ["a file", (at: string) => writeFile(at, "x"), true],
    ["a folder that cannot be searched", (at: string) => mkdir(at, { mode: 0 }), true],
  ] as const)(
    "a deep path through %s: the folder above it still decides",
    async (name, make, opens) => {
      const above = `${name.replaceAll(" ", "-")}/${"a/".repeat(20)}`;
      const here = `${above}here`;
      await mkdir(path.join(root, above), { recursive: true });
      await make(path.join(root, here));
      if (name.startsWith("a folder") && process.getuid?.() !== 0)
        await expect(realpathOnDisk(path.join(root, here, "b"))).rejects.toThrow("EACCES");
      let below = path.join(root, here);
      expect(
        await realpathOnDisk(below).then(
          () => true,
          () => false,
        ),
      ).toBe(opens);
      for (let depth = 0; depth < 20; depth += 1) {
        below = path.join(below, "b");
        await expect(realpathOnDisk(below)).rejects.toThrow();
      }
      for (const kind of ["local", "docker"] as const) {
        const line = `touch ${here}/${"b/".repeat(20)}new.txt`;
        expect(await inspect(kind, line, [above])).toMatch(/protected path/u);
        expect(await inspect(kind, line, ["keys", `${here}/c`])).toBeUndefined();
      }
    },
  );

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

  it.each([
    // Named from `src`, so only the guard that follows `cd` sees it, not the sandbox's scan of the words.
    ["local", "a shell line", "realpath", "keys"],
    ["local", "a plain command", "realpath", "keys"],
    // A link that leads somewhere only inside the container.
    ["docker", "a shell line", "readlink", "/workspace/keys"],
  ] as const)(
    "%s, %s, a link that appears during the check: refused",
    async (kind, form, call, target) => {
      const name = `later-${kind}-${form.length}`;
      const link = path.join(root, name);
      const others = Array.from({ length: 20 }, (_, k) => `file${k}.ts`);
      reads.afterRead = { call, at: link, then: () => symlink(target, link) };
      const { refusal } = await sandboxOf(kind, ["keys"]).inspectCommand(
        form === "a shell line"
          ? {
              command: "bash",
              args: ["-lc", `cd src; cat ../${name}/a ${others.join(" ")} ../${name}/value.txt`],
            }
          : { command: "cat", args: [`${name}/a`, ...others, `${name}/value.txt`] },
      );
      expect(reads.afterRead).toBeUndefined(); // the link was made while the line was being checked
      expect(refusal).toMatch(/protected path: keys/u);
    },
  );

  it.each(["local", "docker"] as const)(
    "%s, a folder that appears during the check: a protected name in it is refused",
    async (kind) => {
      const name = `folder-${kind}`;
      const folder = path.join(root, name);
      const then = () => mkdir(folder).then(() => undefined);
      reads.afterRead = { call: "realpath", at: folder, then };
      const { refusal } = await sandboxOf(kind, []).inspectCommand({
        command: "bash",
        args: ["-lc", `cat ${name}/a ${name}/.env`],
      });
      expect(reads.afterRead).toBeUndefined();
      expect(refusal).toMatch(new RegExp(`protected path: ${name}/\\.env`, "u"));
    },
  );

  it.each([
    ["local", "a folder", "realpath", "keys"],
    ["local", "a link", "realpath", "keys"],
    // Links that lead somewhere only inside the container.
    ["docker", "a folder", "readlink", "/workspace/keys"],
    ["docker", "a link", "readlink", "/workspace/keys"],
  ] as const)(
    "%s, %s that leads to the protected folder after it was read: refused",
    async (kind, before, call, target) => {
      const name = `swapped-${kind}-${before.length}`;
      const place = path.join(root, name);
      if (before === "a link") await symlink("d0", place);
      else await mkdir(place);
      const swap = async () => {
        await rm(place, { recursive: true });
        await symlink(target, place);
      };
      reads.afterRead = { call, at: place, then: swap };
      const line = `cd src; cat ../${name}/. ../${name}/../plain.txt ../${name}/value.txt`;
      const refused = await inspect(kind, line, ["keys"]);
      expect(reads.afterRead).toBeUndefined(); // it was swapped while the line was being checked
      expect(refused).toMatch(/protected path: keys/u);
    },
  );

  it.each(["local", "docker"] as const)(
    "%s, a signal on Object.prototype does not stop the check",
    async (kind) => {
      await symlink("../keys/value.txt", path.join(root, "src", `z-${kind}`));
      const aborted = AbortSignal.abort();
      Object.defineProperty(Object.prototype, "signal", { configurable: true, get: () => aborted });
      try {
        expect(await inspect(kind, "cat src/*", ["keys"])).toMatch(/protected path: keys/u);
      } finally {
        delete (Object.prototype as { signal?: unknown }).signal;
      }
    },
  );

  it("asks the sandbox's own rule about each path once, however the line spells it", async () => {
    const protectedPathOf = vi.fn(async () => undefined);
    await guardShellCommand(["bash", "-lc", "cat src/a ./src/a src/./a; cd src; cat a ../src/a"], {
      root,
      cwd: root,
      env: {},
      denylist: [],
      deniedProgram: () => false,
      protectedPathOf,
    });
    const asked = protectedPathOf.mock.calls.map(([absolute]: unknown[]) => absolute);
    expect(asked).toContain(path.join(root, "src", "a"));
    expect(asked).toEqual([...new Set(asked)]);
  });

  it("a path Git ignores is refused in every check of a command, whenever it starts to be ignored", async () => {
    const repository = await realpathOnDisk(await mkdtemp(path.join(tmpdir(), "omega-ignored-")));
    const [ignore, folder] = [path.join(repository, ".gitignore"), path.join(repository, "new")];
    /** Inspects one command; `*.log` becomes ignored right after the `nth` read of a folder that did not exist until then. */
    const inspectIgnoring = async (nth: number): Promise<{ refusal?: string; seen: number }> => {
      await rm(ignore, { force: true });
      await rm(folder, { recursive: true, force: true });
      let seen = 0;
      const listen = (): void => {
        reads.afterRead = {
          call: "realpath",
          at: folder,
          then: async () => {
            seen += 1;
            listen();
            if (seen !== nth) return;
            await writeFile(ignore, "*.log\n");
            await mkdir(folder);
          },
        };
      };
      listen();
      const { refusal } = await new LocalSandbox({
        mode: "local",
        root: repository,
        antiLeak: { forbiddenPaths: ["keys"], protectIgnoredPaths: true },
      }).inspectCommand({ command: "cat", args: ["later.log", "new/a"] });
      reads.afterRead = undefined;
      return { seen, ...(refusal !== undefined ? { refusal } : {}) };
    };
    try {
      execFileSync("git", ["init", "-q"], { cwd: repository });
      const { refusal, seen } = await inspectIgnoring(0);
      expect(refusal).toBeUndefined();
      expect(seen).toBeGreaterThan(1);
      for (let nth = 1; nth < seen; nth += 1) {
        expect((await inspectIgnoring(nth)).refusal, `after read ${nth} of ${seen}`).toMatch(
          /read-only path: later\.log/u,
        );
      }
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it("each program of a line checked again is graded once", async () => {
    reads.afterRead = {
      call: "realpath",
      at: path.join(root, "plain"),
      then: () => mkdir(path.join(root, "plain")).then(() => undefined),
    };
    const seen: string[] = [];
    const verdict = await guardShellCommand(["bash", "-lc", "cd plain; ls a; cat b"], {
      root,
      cwd: root,
      env: {},
      denylist: [],
      deniedProgram: () => false,
      onProgram: (words) => seen.push(words.join(" ")),
      protectedPathOf: async () => undefined,
    });
    expect(reads.afterRead).toBeUndefined();
    expect(verdict.protectedPath).toBeUndefined();
    expect(seen).toEqual(["cd plain", "ls a", "cat b"]);
  });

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
