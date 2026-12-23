/**
 * Which file a container runtime is started from, and with what environment. The runtimes are stub scripts that write
 * down the name they were called by; no real Docker or Podman is used.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askContainerRuntime } from "./container-runtime-answer.js";
import {
  containerRuntimeFromExecutable,
  resolveDefaultContainerRuntimeExecutable,
} from "./container-runtime.js";
import { createContainerSandboxProvider } from "./harness-os/sandbox-docker/provider.js";
import { buildCliEnv, projectEnvArgs } from "./harness-os/sandbox-docker/run-args.js";
import { validateSensitiveEnvironment } from "./harness-os/sandbox/sensitive-environment.js";
import { DockerSandbox } from "./sandbox.js";

const NAMES = [
  "PATH",
  "HOME",
  "OMEGA_CONTAINER_RUNTIME",
  "OMEGA_CONTAINER_SANDBOX_DOCKER_HOST",
  "OMEGA_CONTAINER_SANDBOX_DOCKER_CONTEXT",
  "CONTAINER_HOST",
] as const;
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
let outer: string;

beforeEach(() => {
  outer = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-runtime-found-")));
  for (const name of NAMES.slice(2)) delete process.env[name];
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(outer, { recursive: true, force: true });
});

function folder(...parts: string[]): string {
  const dir = path.join(outer, ...parts);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
/** What the real programs print for `--version` and `version`. Podman says its name in the first only when it is called by it. */
const VERSIONS = {
  docker: ["Docker version 29.1.3, build f52814d", "Client: Docker Engine - Community"],
  "podman-docker's script": ["podman version 4.9.3", "Client:       Podman Engine"],
  "a renamed Podman": ["docker version 4.9.3", "Client:       Podman Engine"],
  "a program that does not say": ["", ""],
} as const;
type Says = keyof typeof VERSIONS;
/** The lines of a stub that answer those two questions, each noted in the file `asked` with the HOME it came with. */
const answering = (says: Says): string => `case "$1" in
  --version | version) printf '%s|%s|%s\\n' "\${0##*/}" "$HOME" "$*" >> '${path.join(outer, "asked")}' ;;
esac
case "$1" in
  --version) echo '${VERSIONS[says][0]}'; exit 0 ;;
  version) echo '${VERSIONS[says][1]}'; exit 0 ;;
esac
`;
/** A runtime that logs the name it was called by, its HOME and its arguments, then fails. */
function stub(dir: string, name: string, says: Says = "docker"): string {
  const file = path.join(dir, name);
  const log = path.join(outer, "calls");
  const script = `#!/bin/sh\n${answering(says)}printf '%s|%s|%s\\n' "\${0##*/}" "$HOME" "$*" >> '${log}'\nexit 1\n`;
  writeFileSync(file, script, { mode: 0o755 });
  return file;
}
type Call = { readonly name: string; readonly home: string; readonly args: string };
function calls(file: "calls" | "asked" = "calls"): Call[] {
  const log = path.join(outer, file);
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const [name = "", home = "", args = ""] = line.split("|");
      return { name, home, args };
    });
}
/** `docker` as snap installs it: a link to one launcher that acts on the name it was called by. */
function launcher(name = "docker"): string {
  const link = path.join(folder("bin"), name);
  symlinkSync(stub(folder("lib"), "launcher"), link);
  return link;
}
const find = (dir: string, root?: string) =>
  resolveDefaultContainerRuntimeExecutable({ PATH: dir }, root === undefined ? {} : { root });
const REFUSED = "Unable to resolve a trusted Docker or Podman executable from PATH.";

describe.skipIf(process.platform === "win32")("the runtime file that is run", () => {
  it("is the one found on PATH, not the file it links to", () => {
    const link = launcher();
    expect(find(path.dirname(link)).path).toBe(link);
  });

  it("keeps the name docker when the container provider calls it", async () => {
    process.env["PATH"] = `${path.dirname(launcher())}${path.delimiter}/usr/bin:/bin`;
    const provider = createContainerSandboxProvider({ baseDir: folder("base") });
    await provider.isAvailable();
    const workspace = await provider.createWorkspace();
    await provider.exec(workspace, { command: "true" }).catch(() => undefined);
    expect(calls().filter(({ args }) => args.startsWith("run "))).toHaveLength(2);
    expect(new Set(calls().map(({ name }) => name))).toEqual(new Set(["docker"]));
  });

  it("keeps the name docker when DockerSandbox calls it, and stops when the link changes", async () => {
    const link = launcher();
    process.env["PATH"] = `${path.dirname(link)}${path.delimiter}/usr/bin:/bin`;
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root: folder("w") });
    const run = () => sandbox.run({ command: "true" }).then(String, String);
    await run();
    expect(new Set(calls().map(({ name }) => name))).toEqual(new Set(["docker"]));

    const before = calls().length;
    rmSync(link);
    symlinkSync(stub(folder("lib"), "other"), link);
    expect(await run()).toContain("file identity changed");
    rmSync(link);
    expect(await run()).toContain("is missing or not executable");
    expect(calls()).toHaveLength(before);
  });

  it("is refused when any link on the way to it lies in the workspace", () => {
    const root = folder("workspace");
    const real = stub(folder("lib"), "docker");
    symlinkSync(real, path.join(root, "hop"));
    symlinkSync(path.join(root, "hop"), path.join(folder("file-link"), "docker"));
    symlinkSync(path.dirname(real), path.join(root, "bin"));
    symlinkSync(path.join(root, "bin"), path.join(outer, "folder-link"));
    symlinkSync("../workspace/hop", path.join(folder("relative-link"), "docker"));
    for (const dir of ["file-link", "folder-link", "relative-link"]) {
      expect(() => find(path.join(outer, dir), root), dir).toThrow(REFUSED);
    }
    expect(find(path.dirname(real), root).path).toBe(real);
  });

  it("takes the workspace from its own options only", () => {
    const docker = stub(folder("bin"), "docker");
    Object.defineProperty(Object.prototype, "root", { value: outer, configurable: true });
    try {
      expect(find(path.dirname(docker)).path).toBe(docker);
    } finally {
      delete (Object.prototype as { root?: unknown }).root;
    }
  });

  it("counts a docker that links to Podman as Podman", () => {
    const link = path.join(folder("bin"), "docker");
    symlinkSync(stub(folder("lib"), "podman"), link);
    expect(find(path.dirname(link))).toMatchObject({ path: link, runtime: "podman" });
    expect(containerRuntimeFromExecutable(link)).toBe("podman");
  });
});

/** What the provider answers at the first call that needs its container CLI. The workspace made for it is removed. */
const firstUse = async (
  config: Parameters<typeof createContainerSandboxProvider>[0],
): Promise<string> => {
  const provider = createContainerSandboxProvider(config);
  const workspace = await provider.createWorkspace();
  try {
    return await provider.exec(workspace, { command: "true" }).then(
      () => "ran",
      (error: unknown) => String(error),
    );
  } finally {
    await provider.destroyWorkspace(workspace);
    expect(existsSync(workspace.rootDir)).toBe(false);
  }
};

describe.skipIf(process.platform === "win32")("the container provider's runtime", () => {
  it("stops when the only docker is one it does not trust", () => {
    const baseDir = folder("base");
    const planted = path.dirname(stub(folder("base", "bin"), "docker"));
    for (const entry of [planted, path.relative(process.cwd(), planted)]) {
      process.env["PATH"] = entry;
      expect(() => createContainerSandboxProvider({ baseDir }), entry).toThrow(REFUSED);
    }
  });

  it("still builds on a host with no runtime at all, as before", () => {
    process.env["PATH"] = folder("empty");
    const provider = createContainerSandboxProvider({ baseDir: folder("base") });
    expect(provider.isolationPolicy.binaryPath).toBe("docker");
  });

  it.each([
    ["OMEGA_CONTAINER_SANDBOX_DOCKER_HOST", "unix:///run/omega-test.sock"],
    ["OMEGA_CONTAINER_SANDBOX_DOCKER_CONTEXT", "omega-test"],
    // Starts eighteen programs one after the other.
  ])(
    "does not swap the engine %s names for local Podman",
    { timeout: 30_000 },
    async (name, value) => {
      const podman = stub(folder("bin"), "podman");
      process.env["PATH"] = path.dirname(podman);
      process.env[name] = value;
      const baseDir = folder("base");
      expect(() => createContainerSandboxProvider({ baseDir })).toThrow(name);
      expect(() => createContainerSandboxProvider({ baseDir, binaryPath: podman })).toThrow(name);
      expect(() => createContainerSandboxProvider({ baseDir, binaryPath: "podman" })).toThrow(name);
      for (const says of [
        "podman-docker's script",
        "a renamed Podman",
        "a program that does not say",
      ] as const) {
        const other = stub(folder(says), "docker", says);
        const refusal =
          says === "a program that does not say" ? "may be Podman, as its version" : "is Podman";
        process.env["PATH"] = path.dirname(other);
        expect(await firstUse({ baseDir }), says).toContain(refusal);
        for (const binaryPath of [other, "docker"]) {
          expect(await firstUse({ baseDir, binaryPath }), says).toContain(refusal);
        }
      }
      expect(calls()).toEqual([]);

      process.env["PATH"] = path.dirname(podman);
      const docker = stub(path.dirname(podman), "docker");
      expect(createContainerSandboxProvider({ baseDir }).isolationPolicy.binaryPath).toBe(docker);
      delete process.env[name];
      rmSync(docker);
      expect(createContainerSandboxProvider({ baseDir }).isolationPolicy.binaryPath).toBe(podman);
    },
  );
});

describe("names that steer Podman", () => {
  it.each([
    "CONTAINER_HOST",
    "CONTAINER_CONNECTION",
    "CONTAINER_SSHKEY",
    "CONTAINERS_CONF",
    "CONTAINERS_CONF_OVERRIDE",
    "CONTAINERS_STORAGE_CONF",
    "CONTAINERS_HELPER_BINARY_DIR",
    "_CONTAINERS_USERNS_CONFIGURED",
    "PODMAN_CONNECTIONS_CONF",
    "REGISTRY_AUTH_FILE",
    "STORAGE_DRIVER",
    "STORAGE_OPTS",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
  ])("refuses %s as a sensitive variable, as it does DOCKER_HOST", (name) => {
    const value = "omega-test-value";
    const check = (key: string) =>
      validateSensitiveEnvironment({ command: "true" }, [{ name: key, value }]);
    expect(() => check(name)).toThrow("reserved variable name");
    expect(() => check("DOCKER_HOST")).toThrow("reserved variable name");
    expect(check("STORAGE_TOKEN").names).toEqual(["STORAGE_TOKEN"]);
  });

  it.each([
    "CONTAINER_REGISTRY_TOKEN",
    "CONTAINER_API_KEY",
    "CONTAINERS_TEAM_TOKEN",
    "PODMAN_PASSWORD",
    "MY_CONTAINER_HOST",
  ])("takes %s, which Podman does not read, as a sensitive variable", (name) => {
    const entry = { name, value: "omega-test-value" };
    expect(validateSensitiveEnvironment({ command: "true" }, [entry]).names).toEqual([name]);
  });

  it("passes no host value of them on when the sandbox has its own engine", () => {
    process.env["CONTAINER_HOST"] = "unix:///run/omega-test-host.sock";
    const request = { envPassthrough: ["CONTAINER_HOST"] };
    expect(projectEnvArgs(request).cliEnvKeys).toEqual(["CONTAINER_HOST"]);
    process.env["OMEGA_CONTAINER_SANDBOX_DOCKER_HOST"] = "unix:///run/omega-test.sock";
    expect(projectEnvArgs(request)).toEqual({ args: [], cliEnvKeys: [] });
    expect(buildCliEnv(["CONTAINER_HOST"])["CONTAINER_HOST"]).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("the HOME DockerSandbox gives the runtime", () => {
  it.each(["docker", "podman"])("is the user's own for %s, never a shared folder", async (name) => {
    process.env["PATH"] =
      `${path.dirname(stub(folder("bin"), name))}${path.delimiter}/usr/bin:/bin`;
    process.env["OMEGA_CONTAINER_RUNTIME"] = name; // a real Docker may be in /usr/bin
    const homes = async (home: string | undefined) => {
      if (home === undefined) delete process.env["HOME"];
      else process.env["HOME"] = home;
      rmSync(path.join(outer, "calls"), { force: true });
      const sandbox = new DockerSandbox({
        mode: "docker",
        image: "unused:test",
        root: folder("w"),
      });
      await sandbox.run({ command: "true" }).catch(() => undefined);
      return [...new Set(calls().map((call) => call.home))];
    };
    const own = folder("home");
    expect(await homes(own)).toEqual([own]);
    for (const home of [undefined, "", "relative"]) {
      const [seen, ...others] = await homes(home);
      expect(others).toEqual([]);
      expect(path.isAbsolute(seen ?? "")).toBe(true);
      expect(["/tmp", realpathSync("/tmp"), tmpdir()]).not.toContain(seen);
    }
  });
});

describe.skipIf(process.platform === "win32")("a home folder sandboxed commands can write", () => {
  const CONFIG = path.join(".config", "containers");
  /** Each way Podman's own files can lie inside the project: `[HOME, root]`. */
  const layouts: Record<string, () => readonly [string, string]> = {
    "is the project": () => [folder("project"), folder("project")],
    "is a folder below the project": () => [folder("project", "home"), folder("project")],
    "is a link into the project": () => {
      symlinkSync(folder("project", "home"), path.join(outer, "home-link"));
      return [path.join(outer, "home-link"), folder("project")];
    },
    "is below the project, which is given as a link": () => {
      symlinkSync(folder("real-project"), path.join(outer, "project-link"));
      return [folder("real-project", "home"), path.join(outer, "project-link")];
    },
    "keeps Podman's settings in the project": () => [
      folder("home"),
      folder("home", ".config", "containers").replace(`${path.sep}containers`, ""),
    ],
    "links Podman's settings folder to the project": () => {
      symlinkSync(
        folder("project", "containers"),
        path.join(folder("home", ".config"), "containers"),
      );
      return [folder("home"), folder("project")];
    },
    "links one settings file to a file the project does not have yet": () => {
      const link = path.join(folder("home", CONFIG), "containers.conf");
      symlinkSync(path.join(folder("project"), "containers.conf"), link);
      return [folder("home"), folder("project")];
    },
    "links an extra settings file to the project": () => {
      const link = path.join(folder("home", CONFIG, "containers.conf.d"), "10-own.conf");
      symlinkSync(path.join(folder("project"), "own.conf"), link);
      return [folder("home"), folder("project")];
    },
    "links Podman's images to the project": () => {
      const link = path.join(folder("home", ".local", "share"), "containers");
      symlinkSync(folder("project"), link);
      return [folder("home"), folder("project")];
    },
    "links only the storage of Podman's images to the project": () => {
      const link = path.join(folder("home", ".local", "share", "containers"), "storage");
      symlinkSync(folder("project", "storage"), link);
      return [folder("home"), folder("project")];
    },
  };
  const useRuntime = (name: string, says?: Says): string => {
    const file = stub(folder("bin"), name, says);
    process.env["PATH"] = `${path.dirname(file)}${path.delimiter}/usr/bin:/bin`;
    process.env["OMEGA_CONTAINER_RUNTIME"] = name; // a real Docker may be in /usr/bin
    return file;
  };
  const sandbox = (root: string, dockerExecutable?: string) =>
    new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    });
  const run = (target: DockerSandbox) => target.run({ command: "true" }).then(String, String);
  const REFUSAL = "Podman is refused: it reads its settings and images from the home folder";

  it.each(Object.keys(layouts))("is refused with Podman when it %s", async (layout) => {
    const podman = useRuntime("podman");
    const [home, root] = layouts[layout]!();
    process.env["HOME"] = home;
    expect(await run(sandbox(root))).toContain(REFUSAL);
    expect(await run(sandbox(root, podman))).toContain(REFUSAL);
    await expect(sandbox(root).beginExecutedVerificationAttempt()).rejects.toThrow(REFUSAL);
    expect(() => createContainerSandboxProvider({ baseDir: root })).toThrow(REFUSAL);
    expect([...calls(), ...calls("asked")]).toEqual([]);
  });

  const OTHERS = {
    "podman-docker's script": REFUSAL,
    "a renamed Podman": REFUSAL,
    "a program that does not say":
      "The container runtime is refused: it may be Podman, as its version names neither, and Podman reads its settings",
  } as const;
  const others = Object.entries(OTHERS) as [keyof typeof OTHERS, string][];
  it.each(
    others.flatMap((other) => Object.keys(layouts).map((layout) => [...other, layout] as const)),
  )("is refused with a docker that is %s (%s) when it %s", async (says, refusal, layout) => {
    const docker = useRuntime("docker", says);
    const [home, root] = layouts[layout]!();
    process.env["HOME"] = home;
    expect(await run(sandbox(root))).toContain(refusal);
    expect(await run(sandbox(root, docker))).toContain(refusal);
    await expect(sandbox(root).beginExecutedVerificationAttempt()).rejects.toThrow(refusal);
    expect(calls("asked").length).toBeGreaterThan(0);
    const available = await createContainerSandboxProvider({ baseDir: root }).isAvailable();
    expect(available).toMatchObject({ available: false, reason: "invalid_config" });
    // A base folder given as a link is refused for that first.
    const linked = root.endsWith("project-link");
    expect(String(available.detail)).toContain(linked ? "canonical 0700 directory" : refusal);
    if (!linked) expect(await firstUse({ baseDir: root })).toContain(refusal);
    expect(calls()).toEqual([]);
    // Asking it runs it, so that too must not happen with a HOME a sandboxed command can write.
    const homes = calls("asked").map((call) => call.home);
    expect(homes.length).toBeGreaterThan(0);
    expect(homes).not.toContain(home);
  });

  it.each(["podman", "docker"])(
    "is checked again before each command of a Podman named %s",
    async (name) => {
      useRuntime(name, "podman-docker's script");
      process.env["HOME"] = folder("home");
      const target = sandbox(folder("project"));
      expect(await run(target)).not.toContain(REFUSAL);
      const before = calls().length;
      expect(before).toBeGreaterThan(0);
      symlinkSync(
        folder("project", "containers"),
        path.join(folder("home", ".config"), "containers"),
      );
      expect(await run(target)).toContain(REFUSAL);
      expect(calls()).toHaveLength(before);
    },
  );

  it("keeps a workspace that started a service when the CLI is refused afterwards", async () => {
    useRuntime("docker", "podman-docker's script");
    process.env["HOME"] = folder("home");
    const base = folder("project");
    const provider = createContainerSandboxProvider({ baseDir: base, user: "1000:1000" });
    const workspace = await provider.createWorkspace();
    const ports = [{ containerPort: 8080 }];
    await provider.startService(workspace, { id: "web", command: "true", ports }).catch(() => {});
    expect(calls().some((call) => call.args.startsWith("run "))).toBe(true);
    symlinkSync(
      folder("project", "containers"),
      path.join(folder("home", ".config"), "containers"),
    );
    // Its containers cannot be looked for now, so nothing says that none is left.
    await expect(provider.destroyWorkspace(workspace)).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: expect.stringContaining(REFUSAL) })],
    });
    expect(existsSync(workspace.rootDir)).toBe(true);
  });

  it("is used with Podman when only the project lies in it", async () => {
    useRuntime("podman");
    process.env["HOME"] = folder("home");
    folder("home", CONFIG);
    await run(sandbox(folder("home", "code", "project")));
    expect([...new Set(calls().map((call) => call.home))]).toEqual([path.join(outer, "home")]);
    expect(() => createContainerSandboxProvider({ baseDir: folder("home", "base") })).not.toThrow();
  });

  it("is given to Docker, or the folder made for the call when it is in the project", async () => {
    const docker = useRuntime("docker");
    for (const [layout, make] of Object.entries(layouts)) {
      const [home, root] = make();
      process.env["HOME"] = home;
      for (const target of [sandbox(root), sandbox(root, docker)]) {
        rmSync(path.join(outer, "calls"), { force: true });
        expect(await run(target), layout).not.toContain("is refused");
        const homes = [...new Set(calls().map((call) => call.home))];
        if (layout.startsWith("links") || layout.startsWith("keeps")) {
          expect(homes, layout).toEqual([home]);
          continue;
        }
        expect(homes.length, layout).toBeGreaterThan(0);
        for (const seen of homes) {
          expect(path.basename(seen), layout).toBe("docker-cli");
          expect(path.relative(root, seen).startsWith(".."), layout).toBe(true);
        }
      }
      const available = await createContainerSandboxProvider({ baseDir: root }).isAvailable();
      expect(String(available.detail), layout).not.toContain("is refused");
      for (const name of ["home", "home-link", "project", "project-link", "real-project"]) {
        rmSync(path.join(outer, name), { recursive: true, force: true });
      }
    }
  });
});

describe.skipIf(process.platform === "win32")("asking a docker what it is", () => {
  const ask = (docker: string) => askContainerRuntime(docker, folder("base"));

  it("waits until a container is started, and every other refusal comes first", async () => {
    process.env["HOME"] = folder("home");
    const [docker, podman] = [
      stub(folder("bin"), "docker", "a renamed Podman"),
      stub(folder("bin"), "podman"),
    ];
    const provider = createContainerSandboxProvider({
      baseDir: folder("base"),
      binaryPath: docker,
      user: "1000:1000",
      userNamespace: "host",
    });
    const workspace = await provider.createWorkspace();
    await expect(provider.exec(workspace, { command: " " })).rejects.toThrow("non-empty");
    await expect(
      provider.exec({ ...workspace, id: "another" }, { command: "true" }),
    ).rejects.toThrow();
    expect([...calls(), ...calls("asked")]).toEqual([]);

    await provider.exec(workspace, { command: "true" }).catch(() => undefined);
    await provider.exec(workspace, { command: "true" }).catch(() => undefined);
    expect(calls("asked").map((call) => call.args)).toEqual(["--version", "version"]);
    // The answer is used: this one is asked for its user mode as a podman is.
    const infoOf = (name: string) =>
      calls().find((call) => call.name === name && call.args.startsWith("info "))?.args;
    const named = createContainerSandboxProvider({
      baseDir: folder("base2"),
      binaryPath: podman,
      user: "1000:1000",
      userNamespace: "host",
    });
    await named.exec(await named.createWorkspace(), { command: "true" }).catch(() => undefined);
    expect(infoOf("docker")).toBeDefined();
    expect(infoOf("docker")).toBe(infoOf("podman"));
  });

  it("happens once for each version of the file", async () => {
    process.env["HOME"] = folder("home");
    const docker = stub(folder("bin"), "docker");
    const target = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root: folder("w"),
      dockerExecutable: docker,
    });
    for (let run = 0; run < 2; run += 1)
      await target.run({ command: "true" }).catch(() => undefined);
    expect(ask(docker).runtime).toBe("docker");
    expect(calls("asked").map((call) => call.args)).toEqual(["--version"]);

    stub(path.dirname(docker), "docker", "a renamed Podman");
    expect(ask(docker).runtime).toBe("podman");
    expect(ask(docker).runtime).toBe("podman");
    expect(calls("asked").map((call) => call.args)).toEqual(["--version", "--version", "version"]);
  });

  it("does not happen for a file that is not the trusted one", async () => {
    const docker = stub(folder("bin"), "docker");
    const target = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root: folder("w"),
      dockerExecutable: { path: docker, sha256: "0".repeat(64) },
    });
    await expect(target.run({ command: "true" })).rejects.toThrow("SHA-256");
    await expect(target.beginExecutedVerificationAttempt()).rejects.toThrow("SHA-256");
    expect([...calls(), ...calls("asked")]).toEqual([]);
  });

  it("works when Podman's own folder cannot be followed: Docker does not read it", async () => {
    process.env["HOME"] = folder("home");
    const settings = path.join(folder("home", ".config"), "containers");
    symlinkSync(settings, settings);
    const docker = stub(folder("bin"), "docker");
    expect(ask(docker).runtime).toBe("docker");
    const target = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root: folder("w"),
      dockerExecutable: docker,
    });
    await target.run({ command: "true" }).catch(() => undefined);
    expect(calls().some((call) => call.args.startsWith("create "))).toBe(true);
  });

  it("gives it none of the variables that steer Podman", () => {
    process.env["HOME"] = folder("home");
    process.env["CONTAINER_HOST"] = "unix:///run/omega-test-host.sock";
    const docker = path.join(folder("bin"), "docker");
    writeFileSync(
      docker,
      `#!/bin/sh\nenv | cut -d= -f1 > '${outer}/env'\necho podman version 4.9.3\n`,
      { mode: 0o755 },
    );
    expect(ask(docker).runtime).toBe("podman");
    const names = readFileSync(path.join(outer, "env"), "utf8").trim().split("\n");
    expect(
      names.filter((name) => !["HOME", "PATH", "PWD", "SHLVL", "_", "OLDPWD"].includes(name)),
    ).toEqual([]);
  });

  it("stops waiting for one that does not answer, and says so where it matters", async () => {
    const docker = path.join(folder("bin"), "docker");
    writeFileSync(docker, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
    process.env["HOME"] = folder("home");
    expect(ask(docker).runtime).toBe("docker");
    process.env["OMEGA_CONTAINER_SANDBOX_DOCKER_CONTEXT"] = "omega-test";
    const started = Date.now();
    expect(await firstUse({ baseDir: folder("base"), binaryPath: docker })).toContain(
      "may be Podman, as it did not answer `--version` within 5 seconds",
    );
    expect(Date.now() - started).toBeLessThan(4_000); // the first wait counts for this one too
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("DockerSandbox with Podman", () => {
  /** Answers as Podman 4.9 does: its template has no `.Id`, only `.ID`, and its image ID has no `sha256:`. */
  const PODMAN = `#!/bin/sh
state='STATE'
id=$(printf 'c%.0s' $(seq 64))
image=$(printf 'd%.0s' $(seq 64))
case "$1 $2" in
  "info "*) echo true ;;
  "create "*)
    labels=
    mount=
    while [ $# -gt 0 ]; do
      case "$1" in
        --label) labels="$labels\${labels:+,}\\"\${2%%=*}\\":\\"\${2#*=}\\"" ;;
        --volume | -v) mount="\${2%%:*}" ;;
      esac
      shift
    done
    printf '{%s}' "$labels" > "$state"
    printf '%s' "$mount" > "$state.mount"
    echo "$id"
    ;;
  "container inspect")
    [ -e "$state" ] || { echo "Error: no such container $5" >&2; exit 125; }
    case "$4" in
      *'.Id}'*) echo "[Error: template: inspect:1:19: can't evaluate field Id" >&2; exit 125 ;;
      *.Mounts*)
        case "$4" in *'"sha256:{{.Image}}"'*) image="sha256:$image" ;; esac
        printf '["%s",%s,"%s",[{"Type":"bind","Source":"%s","Destination":"/app","RW":true}]]\\n' "$id" "$(cat "$state")" "$image" "$(cat "$state.mount")"
        ;;
      *) printf '["%s",%s,{"Running":false,"Paused":false}]\\n' "$id" "$(cat "$state")" ;;
    esac
    ;;
  "start "*) echo from-podman ;;
  "rm "*) rm -f "$state" ;;
esac
`;
  const podmanSandbox = (name: string, says: Says) => {
    const file = path.join(folder("bin"), name);
    const script = PODMAN.replace("STATE", path.join(outer, "container"));
    writeFileSync(file, script.replace("#!/bin/sh\n", `#!/bin/sh\n${answering(says)}`), {
      mode: 0o755,
    });
    process.env["PATH"] = `${path.dirname(file)}${path.delimiter}/usr/bin:/bin`;
    process.env["OMEGA_CONTAINER_RUNTIME"] = name; // a real Docker may be in /usr/bin
    process.env["HOME"] = folder("home");
    return new DockerSandbox({ mode: "docker", image: "unused:test", root: folder("w") });
  };

  it.each([
    ["podman", "podman-docker's script"],
    ["docker", "podman-docker's script"],
    ["docker", "a renamed Podman"],
  ] as const)("runs a command and removes the container, as %s (%s)", async (name, says) => {
    const result = await podmanSandbox(name, says).run({ command: "true" });
    expect(result).toMatchObject({ exitCode: 0, stdout: "from-podman\n" });
    expect(existsSync(path.join(outer, "container"))).toBe(false);
  });
});
