import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./index.js";
import {
  linuxStorePaths,
  lookUpLinuxPath,
  movableFoldersAbove,
} from "./sandbox-linux-hidden-folders.js";
import {
  linuxMountCommand,
  planLinuxMountConfinement,
  probeLinuxMountConfinement,
  type LinuxMountPlan,
} from "./sandbox-linux-mount-confinement.js";

/**
 * The hiding is the same for every command of a session: the folders above a hidden path are held in place, a closed folder is
 * hidden as a whole, and the places found before are remembered.
 */
const LINUX = process.platform === "linux";
const ROOT_USER = process.getuid?.() === 0;
const LIVE = LINUX && probeLinuxMountConfinement().ok;
const homeBefore = process.env.HOME;
let base: string, home: string, work: string;
const closed: string[] = [];

beforeEach(() => {
  // Not under /tmp: a sandbox gives its commands a private one, where this home would not be at all.
  base = realpathSync(mkdtempSync(path.join(LINUX ? "/var/tmp" : tmpdir(), "omega-hidden-")));
  home = path.join(base, "home");
  work = path.join(home, "project");
  for (const folder of [".config/gcloud", ".docker", "project/.git"])
    mkdirSync(path.join(home, folder), { recursive: true });
  writeFileSync(path.join(home, ".config/gcloud/creds"), "KEPT-APART\n");
  writeFileSync(path.join(home, ".docker/config.json"), "KEPT-APART\n");
});
afterEach(() => {
  if (homeBefore === undefined) delete process.env.HOME;
  else process.env.HOME = homeBefore;
  for (const folder of closed.splice(0)) if (existsSync(folder)) chmodSync(folder, 0o700);
  rmSync(base, { recursive: true, force: true });
});

function close(folder: string): void {
  closed.unshift(folder);
  chmodSync(folder, 0o000);
}
const plan = (
  extra: Partial<Parameters<typeof planLinuxMountConfinement>[0]> = {},
): LinuxMountPlan =>
  planLinuxMountConfinement({
    root: work,
    hideHomeSecrets: true,
    homeDirectories: [home],
    ...extra,
  });

describe.runIf(LINUX)("looking up what must be hidden", () => {
  it("tells a path that is gone from one that may not be looked at", () => {
    expect(lookUpLinuxPath(path.join(home, ".config/gcloud"))).toEqual({
      real: path.join(home, ".config/gcloud"),
    });
    expect(lookUpLinuxPath(path.join(home, "none/gcloud"))).toEqual({});
    expect(lookUpLinuxPath(path.join(home, ".docker/config.json/below"))).toEqual({});
  });
  it.skipIf(ROOT_USER)("names the closed folder, also behind a link, and whose it is", () => {
    mkdirSync(path.join(home, "dotfiles"));
    renameSync(path.join(home, ".config"), path.join(home, "dotfiles/config"));
    symlinkSync("dotfiles/config", path.join(home, ".config"));
    close(path.join(home, "dotfiles"));
    expect(lookUpLinuxPath(path.join(home, ".config/gcloud"))).toEqual({
      closed: { folder: path.join(home, "dotfiles"), own: true },
    });
  });
  it.skipIf(ROOT_USER)(
    "lists the folders above that the caller could move, outermost first, and no others",
    () => {
      expect(
        movableFoldersAbove([
          path.join(home, ".config/gcloud"),
          path.join(home, ".docker/config.json"),
        ]),
      ).toEqual([base, home, path.join(home, ".config"), path.join(home, ".docker")]);
      expect(movableFoldersAbove(["/usr/lib/none"])).toEqual([]);
    },
  );
});

describe.runIf(LINUX)("the plan", () => {
  it("holds the folders above every hidden path", () => {
    const held = plan().heldFolders ?? [];
    expect(held).toEqual(
      expect.arrayContaining([home, path.join(home, ".config"), path.join(home, ".docker")]),
    );
    expect(held).not.toContain(work);
  });
  it("holds nothing when nothing is hidden", () => {
    rmSync(path.join(home, ".config"), { recursive: true });
    rmSync(path.join(home, ".docker"), { recursive: true });
    expect(plan()).not.toHaveProperty("heldFolders");
  });
  it.skipIf(ROOT_USER)("hides a closed folder of the caller's own itself", () => {
    close(path.join(home, ".config"));
    const made = plan();
    expect(made.hidden).toContain(path.join(home, ".config"));
    expect(made).not.toHaveProperty("refusal");
  });
  it.skipIf(ROOT_USER)(
    "refuses, with the folder and the way to open it, when that folder holds the workspace",
    () => {
      close(home);
      expect(plan().refusal).toBe(
        `Sandbox command is refused: the folder ${home} is closed to its own user, so what is below it can be neither used nor hidden. Open it again with: chmod u+rwx '${home}'`,
      );
    },
  );
  it.skipIf(ROOT_USER || lookUpLinuxPath("/root/.config/gcloud").closed === undefined)(
    "leaves a closed folder of another user as it is",
    () => {
      const made = plan({ homeDirectories: ["/root"] });
      expect(made.hidden).toEqual([]);
      expect(made).not.toHaveProperty("refusal");
    },
  );
  it.skipIf(ROOT_USER)(
    "treats the closed folder of an agent socket like that of a store, and refuses where the census looks",
    () => {
      const runtime = path.join(base, "runtime");
      mkdirSync(path.join(runtime, "gnupg"), { recursive: true });
      close(runtime);
      const runtimeSockets = { environments: [{ XDG_RUNTIME_DIR: runtime }] };
      expect(plan({ runtimeSockets }).hidden).toContain(runtime);
      expect(plan({ runtimeSockets, socketCensusRoots: [base] }).refusal).toContain(
        `the folder ${runtime} is closed`,
      );
    },
  );
  it.skipIf(ROOT_USER)("binds a closed folder read-only when a protected file is below it", () => {
    mkdirSync(path.join(work, "sub"));
    writeFileSync(path.join(work, "sub/keep"), "");
    close(path.join(work, "sub"));
    expect(plan({ protectedPaths: ["sub/keep"] }).readOnly).toEqual([path.join(work, "sub")]);
  });
});

/** Counts the answers of `check` while the permissions of `folder` change. */
async function whilePermissionsChange(
  folder: string,
  times: number,
  check: () => string,
): Promise<Record<string, number>> {
  closed.push(folder);
  const change = `const f=require("fs"),d=${JSON.stringify(folder)};console.log("on");for(;;){f.chmodSync(d,0);f.chmodSync(d,0o700)}`;
  const other = spawn(process.execPath, ["-e", change], { stdio: ["ignore", "pipe", "ignore"] });
  const answers: Record<string, number> = {};
  try {
    await once(other.stdout, "data");
    for (let i = 0; i < times; i += 1) {
      const answer = check();
      answers[answer] = (answers[answer] ?? 0) + 1;
    }
    return answers;
  } finally {
    const ended = once(other, "close");
    other.kill("SIGKILL");
    await ended;
  }
}

describe.runIf(LINUX && !ROOT_USER)("looking up a path while permissions change", () => {
  it("gives a settled answer", async () => {
    const answers = await whilePermissionsChange(path.join(home, ".config"), 6000, () => {
      const at = lookUpLinuxPath(path.join(home, ".config/gcloud"));
      return at.real !== undefined ? "there" : at.closed?.own === true ? "closed" : "not there";
    });
    expect(Object.keys(answers).sort()).toEqual(["closed", "there"]);
  });
  it("plans the same hiding every time", async () => {
    const answers = await whilePermissionsChange(path.join(home, ".config"), 1500, () => {
      const { hidden, refusal } = plan();
      const names = [".config/gcloud", ".config"].map((name) => path.join(home, name));
      return refusal !== undefined || names.some((name) => hidden.includes(name)) ? "safe" : "open";
    });
    expect(answers).toEqual({ safe: 1500 });
  });
  it("plans the same sockets every time", { timeout: 30_000 }, async () => {
    const gnupg = path.join(base, "runtime/gnupg");
    mkdirSync(gnupg, { recursive: true });
    const names = ["S.gpg-agent", "S.gpg-agent.ssh"].map((name) => path.join(gnupg, name));
    const servers = names.map((name) => createServer().listen(name));
    try {
      await Promise.all(servers.map((server) => once(server, "listening")));
      const runtimeSockets = { environments: [{ XDG_RUNTIME_DIR: path.join(base, "runtime") }] };
      const agent = { environments: [{ SSH_AUTH_SOCK: names[1]! }] };
      const answers = await whilePermissionsChange(gnupg, 500, () => {
        const safe = [
          { made: plan({ runtimeSockets }), all: names },
          { made: plan({ runtimeSockets: agent }), all: [names[1]!] },
          { made: plan({ hostSocketPaths: names }), all: names },
        ].map(
          ({ made, all }) =>
            made.refusal !== undefined ||
            made.hidden.includes(gnupg) ||
            all.every((name) => made.hidden.includes(name)),
        );
        return safe.map((one) => (one ? "safe" : "open")).join(" ");
      });
      expect(answers).toEqual({ "safe safe safe": 500 });
    } finally {
      for (const server of servers) server.close();
    }
  });
});

describe.runIf(LINUX && !ROOT_USER)("a path that cannot be looked at", () => {
  it("refuses the command and names it, when a folder can be entered but not listed", () => {
    const gnupg = path.join(base, "runtime/gnupg");
    mkdirSync(gnupg, { recursive: true });
    closed.push(gnupg);
    chmodSync(gnupg, 0o100);
    const runtimeSockets = { environments: [{ XDG_RUNTIME_DIR: path.join(base, "runtime") }] };
    expect(plan({ runtimeSockets }).refusal).toContain(
      `could not find out what is at ${path.join(gnupg, "S.gpg-agent")} (EACCES)`,
    );
  });
  it("hides the closed folder that a link among the sockets leads into", () => {
    const run = path.join(base, "run"),
      apart = path.join(base, "apart");
    mkdirSync(run);
    mkdirSync(apart);
    symlinkSync("../apart/agent", path.join(run, "agent"));
    expect(plan({ socketCensusRoots: [run] }).hidden).not.toContain(apart);
    close(apart);
    expect(plan({ socketCensusRoots: [run] }).hidden).toContain(apart);
  });
});

describe.runIf(LINUX)("what an earlier command found", () => {
  const store = (): string => path.join(home, ".config/gcloud");
  it("goes on hiding what a link led to after the link is gone", () => {
    mkdirSync(path.join(home, "dotfiles"));
    renameSync(store(), path.join(home, "dotfiles/gcloud"));
    symlinkSync("../dotfiles/gcloud", store());
    expect(linuxStorePaths(store())).toEqual({ paths: [store()] });
    rmSync(store());
    expect(linuxStorePaths(store())).toEqual({ paths: [path.join(home, "dotfiles/gcloud")] });
    expect(plan().hidden).toContain(path.join(home, "dotfiles/gcloud"));
  });
  it("goes on after a logout that removes only the store", () => {
    expect(linuxStorePaths(store()).paths).toEqual([store()]);
    rmSync(store(), { recursive: true });
    expect(linuxStorePaths(store())).toEqual({ paths: [] });
  });
  it("refuses when the folder that held the store is gone or is another one", () => {
    expect(linuxStorePaths(store()).paths).toEqual([store()]);
    renameSync(path.join(home, ".config"), path.join(home, "elsewhere"));
    expect(linuxStorePaths(store()).refusal).toContain(
      `the folder that held ${store()} was moved or removed`,
    );
    mkdirSync(path.join(home, ".config"));
    expect(plan().refusal).toContain("If you did that yourself, start Omega again.");
  });
  it("says nothing about a store it never found", () => {
    expect(linuxStorePaths(path.join(home, "none/store"))).toEqual({ paths: [] });
  });
});

/** The real setup script under `sh`, with a stand-in `mount` that logs and mounts nothing. */
function runScript(
  thePlan: LinuxMountPlan,
  cwd = work,
): { status: number | null; stdout: string; stderr: string; mounts: string[] } {
  const tools = mkdtempSync(path.join(base, "tools-")),
    log = path.join(tools, "log"),
    mountinfo = path.join(tools, "mountinfo");
  const script = (name: string, body: string): string => {
    writeFileSync(path.join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path.join(tools, name);
  };
  writeFileSync(log, "");
  writeFileSync(
    mountinfo,
    thePlan.hidden.map((entry) => `36 25 0:30 / ${entry} ro - tmpfs tmpfs rw\n`).join(""),
  );
  const mount = script("mount", `echo "$*" >> '${log}'`),
    setpriv = script("setpriv", 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"');
  const wrapped = linuxMountCommand(
    undefined,
    thePlan,
    { mount, setpriv, shell: "/bin/sh", stat: "/usr/bin/stat" },
    "/bin/pwd",
    [],
    { unshare: "/bin/true", mountinfo },
  );
  const args = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
  const ran = spawnSync(args[0]!, args.slice(1), {
    cwd,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  });
  return {
    status: ran.status,
    stdout: ran.stdout,
    stderr: ran.stderr,
    mounts: readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

describe.runIf(LINUX)("the setup script (stand-in mount)", () => {
  it("binds the folders above first, outermost first, then hides, and starts the command in its working directory", () => {
    const ran = runScript(plan());
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toBe(`${work}\n`);
    const at = (part: string): number => ran.mounts.findIndex((line) => line.includes(part));
    const config = path.join(home, ".config");
    expect(at("--make-rprivate")).toBe(0);
    expect(at(`--rbind -- ${home} ${home}`)).toBeGreaterThan(0);
    expect(at(`--rbind -- ${config} ${config}`)).toBeGreaterThan(at(`--rbind -- ${home} ${home}`));
    expect(at(`tmpfs ${path.join(config, "gcloud")}`)).toBeGreaterThan(
      at(`--rbind -- ${config} ${config}`),
    );
  });
  it("exits 125 when a folder above is a link or another folder by then", () => {
    const made = plan(),
      config = path.join(home, ".config");
    renameSync(config, path.join(home, "elsewhere"));
    symlinkSync("elsewhere", config);
    expect(runScript(made)).toMatchObject({
      status: 125,
      stdout: "",
      stderr: expect.stringContaining(`symlink now: ${config}`),
    });
    rmSync(config);
    mkdirSync(config);
    expect(runScript(made)).toMatchObject({
      status: 125,
      stdout: "",
      stderr: expect.stringContaining(`not the one that was planned: ${config}`),
    });
  });
  it.skipIf(ROOT_USER)(
    "exits 125 when a hidden path is below a folder closed since the plan",
    () => {
      const { identities: _planned, heldFolders: _held, ...made } = plan();
      close(path.join(home, ".config"));
      expect(runScript(made)).toMatchObject({
        status: 125,
        stdout: "",
        stderr: expect.stringContaining(`the folder ${path.join(home, ".config")} is closed`),
      });
    },
  );
});

describe.runIf(LIVE)("two commands, one after the other (real namespaces)", () => {
  async function twice(
    root: string,
    first: string,
    second: string,
  ): Promise<{ first: string; second: string }> {
    process.env.HOME = home;
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "auto",
      antiLeak: { forbiddenPaths: [".git"] },
    });
    const run = async (line: string): Promise<string> => {
      const ran = await sandbox.run({ command: "/bin/sh", args: ["-c", line] });
      return `${ran.stdout}${ran.stderr}`;
    };
    try {
      return { first: await run(first), second: await run(second) };
    } finally {
      await sandbox.dispose();
    }
  }
  it("neither reads a store, by a full or a relative path", async () => {
    const ran = await twice(
      work,
      `cat ${home}/.config/gcloud/creds ../.config/gcloud/creds; echo done`,
      "cat ../.docker/config.json ../.config/gcloud/creds; echo done",
    );
    expect(ran.first + ran.second).not.toContain("KEPT-APART");
    expect(ran.second).toContain("done");
  });
  it("the folder above a store stays where it is, also when the home is the workspace", async () => {
    mkdirSync(path.join(home, ".git"));
    const ran = await twice(
      home,
      "mv .config moved; echo done",
      "cat moved/gcloud/creds .config/gcloud/creds; echo done",
    );
    expect(existsSync(path.join(home, "moved"))).toBe(false);
    expect(ran.second).toContain("done");
    expect(ran.second).not.toContain("KEPT-APART");
  });
  it.skipIf(ROOT_USER)(
    "a command is refused, with the way to open it, when its own workspace is below a closed folder",
    async () => {
      process.env.HOME = home;
      const sandbox = new LocalSandbox({ mode: "local", root: work, confineShell: "auto" });
      close(home);
      await expect(sandbox.run({ command: "/bin/true" })).rejects.toThrow(
        `Open it again with: chmod u+rwx '${home}'`,
      );
      await sandbox.dispose();
    },
  );
  it("a command is refused when the folder that held a store has gone since", async () => {
    process.env.HOME = home;
    const sandbox = new LocalSandbox({ mode: "local", root: work, confineShell: "auto" });
    expect((await sandbox.run({ command: "/bin/echo", args: ["ran"] })).stdout).toBe("ran\n");
    renameSync(path.join(home, ".config"), path.join(home, "elsewhere"));
    await expect(sandbox.run({ command: "/bin/echo", args: ["ran"] })).rejects.toThrow(
      "was moved or removed since this session started",
    );
    await sandbox.dispose();
  });
  it("a closed folder stays closed to the next command", async () => {
    closed.push(path.join(home, ".config"));
    const ran = await twice(
      work,
      `chmod 000 ${home}/.config; echo done`,
      `chmod 700 ${home}/.config; cat ${home}/.config/gcloud/creds; echo done`,
    );
    expect(ran.second).toContain("done");
    expect(ran.second).not.toContain("KEPT-APART");
  });
});
