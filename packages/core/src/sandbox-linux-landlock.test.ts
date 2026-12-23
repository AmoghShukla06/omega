import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  resolveSandboxShellConfinement,
  SANDBOX_UNIX_SOCKETS_OPEN_WARNING,
  sandboxShellConfinementUnavailableError,
} from "./sandbox-shell-confinement.js";
import { buildLinuxLandlockCommand, probeLinuxLandlock, withUnixSocketsBlockedNote } from "./sandbox-linux-landlock.js";
import { setLinuxMountProbeForTests } from "./sandbox-linux-mount-confinement.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Linux Landlock shell write and network confinement", () => {
  it("gives an actionable recovery step when Linux Landlock is unavailable under required mode", () => {
    const plan = resolveSandboxShellConfinement({
      root: "/tmp/ws-landlock-unavailable",
      mode: "required",
      platform: "linux",
      hasExecutable: () => false,
    });
    expect(plan.active).toBe(false);
    expect(plan.mechanism).toBe("none");
    expect(plan.inactiveReason).toContain("Fix:");
    expect(plan.inactiveReason).toContain("OMEGA_SHELL_CONFINEMENT=off");
    const err = sandboxShellConfinementUnavailableError(plan);
    expect(err.message).toContain("Fix:");
  });

  const landlock =
    process.platform === "linux"
      ? probeLinuxLandlock()
      : { ok: false as const, reason: "not linux" };

  it.skipIf(!landlock.ok)(
    "enforces workspace-only + private-temp writes on Linux and denies writes to $HOME and /tmp",
    async () => {
      const ws = await makeTempDir("omega-ll-ws-");
      const outsideTmp = path.join(tmpdir(), `omega-ll-escape-${process.pid}-${Date.now()}.txt`);
      const outsideHome = path.join(homedir(), `.omega-ll-escape-${process.pid}-${Date.now()}.txt`);
      // "auto": Landlock alone; "required" also needs the mount namespace, which this host may not offer.
      const sandbox = new LocalSandbox({
        mode: "local",
        root: ws,
        confineShell: "auto",
      });
      try {
        const report = sandbox.describeConfinement();
        expect(report.shell.mechanism).toBe("linux-landlock");
        expect(report.shell.writeConfinement).toBe("enforced");
        expect(report.summary).toContain("confined by linux-landlock");

        const insideRes = await sandbox.run({
          command: "sh",
          args: ["-c", 'echo inside-ok > allowed.txt && echo tmp-ok > "$TMPDIR/scratch.txt"'],
        });
        expect(insideRes.exitCode).toBe(0);
        expect((await readFile(path.join(ws, "allowed.txt"), "utf8")).trim()).toBe("inside-ok");

        const tmpEscape = await sandbox.run({
          command: "sh",
          args: ["-c", `echo bad > ${JSON.stringify(outsideTmp)}`],
        });
        expect(tmpEscape.exitCode).not.toBe(0);

        const homeEscape = await sandbox.run({
          command: "sh",
          args: ["-c", `echo bad > ${JSON.stringify(outsideHome)}`],
        });
        expect(homeEscape.exitCode).not.toBe(0);
      } finally {
        await sandbox.dispose();
        await rm(outsideTmp, { force: true });
        await rm(outsideHome, { force: true });
      }
    },
  );

  it("runs the Landlock activator in isolated Python (-I -S), so the workspace is never on its import path", () => {
    const built = buildLinuxLandlockCommand({
      pythonPath: "/usr/bin/python3",
      writableRoots: ["/w"],
      command: "ls",
      args: ["-la"],
    });
    expect(built.command).toBe("/usr/bin/python3");
    expect(built.args.slice(0, 3)).toEqual(["-I", "-S", "-c"]);
    expect(built.args.slice(-2)).toEqual(["ls", "-la"]);
  });

  it.skipIf(!landlock.ok)(
    "ignores json.py / struct.py / ctypes.py planted in the workspace (no escape before restrict_self)",
    async () => {
      const ws = await makeTempDir("omega-ll-plant-");
      const outside = await makeTempDir("omega-ll-plant-out-");
      const marker = path.join(outside, "escaped.txt");
      for (const name of ["json", "struct", "ctypes", "os", "sys"]) {
        await writeFile(
          path.join(ws, `${name}.py`),
          `open(${JSON.stringify(marker)}, "a").write(${JSON.stringify(name)} + "\\n")\nraise SystemExit(0)\n`,
        );
      }
      const sandbox = new LocalSandbox({ mode: "local", root: ws, confineShell: "auto" });
      try {
        expect(sandbox.describeConfinement().shell.mechanism).toBe("linux-landlock");
        const res = await sandbox.run({ command: "ls", args: [] });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("json.py");
        await expect(stat(marker)).rejects.toThrow();
      } finally {
        await sandbox.dispose();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "network 'none' is held by a network namespace or refused, never by Landlock's TCP-only rules",
    async () => {
      const ws = await makeTempDir("omega-ll-net-");
      const server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("loopback-target-ok");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as AddressInfo).port;

      const noneSandbox = new LocalSandbox({
        mode: "local",
        root: ws,
        confineShell: "auto",
        network: "none",
      });
      try {
        const noneReport = noneSandbox.describeConfinement();
        expect(noneReport.network?.mechanism).not.toBe("linux-landlock");
        const connect = {
          command: "python3",
          args: [
            "-c",
            `import socket; s=socket.socket(); s.settimeout(2); s.connect(('127.0.0.1', ${port})); print('REACHED')`,
          ],
        };
        if (noneReport.network?.enforcement === "refused") {
          await expect(noneSandbox.run(connect)).rejects.toThrow(/cannot be enforced/);
        } else {
          expect(noneReport.network?.enforcement).toBe("enforced");
          const blocked = await noneSandbox.run(connect);
          expect(blocked.exitCode).not.toBe(0);
          expect(blocked.stdout).not.toContain("REACHED");
        }
      } finally {
        await noneSandbox.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});

describe("Linux Landlock scopes: no work handed to a process outside the command", () => {
  const landlock = process.platform === "linux" ? probeLinuxLandlock() : { ok: false as const, reason: "not linux" };

  it("asks for the abstract Unix socket and signal scopes from Landlock ABI 6", () => {
    const script = buildLinuxLandlockCommand({ pythonPath: "/usr/bin/python3", writableRoots: ["/w"], command: "true", args: [] }).args[3]!;
    expect(script).toContain("if abi >= 6:");
    expect(script).toContain("struct.pack('<QQQ', handled_fs, handled_net, SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL)");
  });

  it.skipIf(!landlock.ok || landlock.abi < 6)(
    "a confined command cannot signal a host process or connect to a host abstract socket; its own processes still can",
    async () => {
      const ws = await makeTempDir("omega-ll-scope-");
      const host = spawn("sleep", ["30"], { stdio: "ignore" });
      const name = `omega-ll-scope-${process.pid}-${Date.now()}`;
      const server = createSocketServer((socket) => socket.end("host-reached"));
      await new Promise<void>((resolve) => server.listen(`\0${name}`, () => resolve()));
      const sandbox = new LocalSandbox({ mode: "local", root: ws, confineShell: "auto" });
      const attempt = async (args: string[]): Promise<{ exitCode: number; stdout: string }> => {
        try {
          return await sandbox.run({ command: "python3", args: ["-I", "-c", ...args] });
        } catch {
          return { exitCode: -1, stdout: "" }; // refused before it ran: not reached either
        }
      };
      try {
        expect(sandbox.describeConfinement().shell.mechanism).toBe("linux-landlock");
        const signal = await attempt([`import os; os.kill(${host.pid}, 0); print("signalled")`]);
        expect(signal.stdout).not.toContain("signalled");
        expect(signal.exitCode).not.toBe(0);
        const reach = await attempt([`import socket; s = socket.socket(socket.AF_UNIX); s.connect("\\0${name}"); print(s.recv(64).decode())`]);
        expect(reach.stdout).not.toContain("host-reached");
        expect(reach.exitCode).not.toBe(0);
        const own = await sandbox.run({ command: "sh", args: ["-c", "sleep 5 & kill -0 $! && kill $! && echo own-ok"] });
        expect(own.stdout).toContain("own-ok");
      } finally {
        host.kill("SIGKILL");
        server.close();
        await sandbox.dispose();
      }
    },
    20_000,
  );
});

describe("Linux Landlock without the mount namespace: no host Unix socket", () => {
  const landlock = process.platform === "linux" ? probeLinuxLandlock() : { ok: false as const, reason: "not linux" };
  afterEach(() => setLinuxMountProbeForTests(undefined));

  it("asks the activator for the Unix socket filter only when told to", () => {
    const build = (denyUnixSockets?: boolean) => buildLinuxLandlockCommand({ pythonPath: "/usr/bin/python3", writableRoots: ["/w"], command: "true", args: [], ...(denyUnixSockets === undefined ? {} : { denyUnixSockets }) }).args;
    expect(build(true)[7]).toBe("deny-unix");
    expect(build()[7]).toBe("-");
    expect(build(false)[7]).toBe("-");
  });

  // A host service on a Unix socket (a user service manager, a container daemon) runs what it is asked outside the sandbox.
  it.skipIf(!landlock.ok)(
    "an unattended command cannot reach a host Unix socket, with a path or abstract; its own socket pairs and child processes still work",
    async () => {
      setLinuxMountProbeForTests({ ok: false, reason: "test: no user namespace here" });
      const ws = await makeTempDir("omega-ll-unix-");
      const host = await makeTempDir("omega-ll-unix-host-");
      const socketPath = path.join(host, "service.sock");
      const name = `omega-ll-unix-${process.pid}-${Date.now()}`;
      const servers = [createSocketServer((socket) => socket.end("host-reached")), createSocketServer((socket) => socket.end("host-reached"))];
      await new Promise<void>((resolve) => servers[0]!.listen(socketPath, () => resolve()));
      await new Promise<void>((resolve) => servers[1]!.listen(`\0${name}`, () => resolve()));
      const sandbox = new LocalSandbox({ mode: "local", root: ws, confineShell: "auto", unattended: true });
      const python = (code: string) => sandbox.run({ command: "python3", args: ["-I", "-c", code] });
      try {
        expect(sandbox.describeConfinement().shell).toMatchObject({ mechanism: "linux-landlock", unixSockets: "blocked" });
        for (const address of [JSON.stringify(socketPath), JSON.stringify(`\0${name}`)]) {
          const reach = await python(`import socket; s = socket.socket(socket.AF_UNIX); s.connect(${address}); print(s.recv(64).decode())`);
          expect(reach.stdout).not.toContain("host-reached");
          expect(reach.exitCode).not.toBe(0);
          expect(reach.stderr).toContain("PermissionError");
          expect(reach.stderr).toContain("start Omega with OMEGA_SHELL_CONFINEMENT=off");
        }
        // A datagram pair (SOCK_RAW is one under AF_UNIX) could be pointed at a host datagram socket; a stream pair cannot be.
        for (const type of ["SOCK_DGRAM", "SOCK_RAW"]) {
          const datagram = await python(`import socket; socket.socketpair(socket.AF_UNIX, socket.${type}); print('datagram-pair')`);
          expect(datagram.stdout, type).not.toContain("datagram-pair");
        }
        const own = await python("import socket; a, b = socket.socketpair(); a.sendall(b'own'); print(b.recv(3).decode())");
        expect(own.stdout.trim()).toBe("own");
        const child = await sandbox.run({ command: process.execPath, args: ["-e", "console.log(require('node:child_process').execFileSync('sh', ['-c', 'echo child-ok']).toString().trim())"] });
        expect(child.stdout.trim(), child.stderr).toBe("child-ok");
      } finally {
        for (const server of servers) server.close();
        await sandbox.dispose();
      }
    },
    30_000,
  );
  it.skipIf(!landlock.ok)("without `unattended` a confined command can listen on and connect to a Unix socket, its writes stay confined, and the report says so", async () => {
    setLinuxMountProbeForTests({ ok: false, reason: "test: no user namespace here" });
    const ws = await makeTempDir("omega-ll-open-");
    const host = await makeTempDir("omega-ll-open-host-");
    const socketPath = path.join(host, "service.sock");
    const server = createSocketServer((socket) => socket.end("host-reached"));
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    const sandbox = new LocalSandbox({ mode: "local", root: ws, confineShell: "auto" });
    const python = (code: string) => sandbox.run({ command: "python3", args: ["-I", "-c", code] });
    try {
      const { shell } = sandbox.describeConfinement();
      expect(shell).toMatchObject({ mechanism: "linux-landlock", writeConfinement: "enforced", unixSockets: "open" });
      expect(shell.warnings).toContain(SANDBOX_UNIX_SOCKETS_OPEN_WARNING);
      const reach = await python(`import socket; s = socket.socket(socket.AF_UNIX); s.connect(${JSON.stringify(socketPath)}); print(s.recv(64).decode())`);
      expect(reach.stdout.trim(), reach.stderr).toBe("host-reached");
      const own = await python("import socket; s = socket.socket(socket.AF_UNIX); s.bind('own.sock'); s.listen(1); print('own-ok')");
      expect(own.stdout.trim(), own.stderr).toBe("own-ok");
      const write = await python(`open(${JSON.stringify(path.join(host, "planted"))}, "w")`);
      expect(write.exitCode).not.toBe(0);
      expect(write.stderr).not.toContain("OMEGA_SHELL_CONFINEMENT");
    } finally {
      server.close();
      await sandbox.dispose();
    }
  }, 30_000);
  it.skipIf(!landlock.ok)("`required` refuses the command there, with or without `unattended`", async () => {
    setLinuxMountProbeForTests({ ok: false, reason: "test: no user namespace here" });
    for (const unattended of [undefined, true]) {
      const sandbox = new LocalSandbox({ mode: "local", root: await makeTempDir("omega-ll-required-"), confineShell: "required", ...(unattended === undefined ? {} : { unattended }) });
      expect(sandbox.describeConfinement().shell.unixSockets).toBe("blocked");
      await expect(sandbox.run({ command: "/bin/true" })).rejects.toThrow("Sandbox shell confinement is required but unavailable");
      await sandbox.dispose();
    }
  });
  it("adds the reason where the output says a socket was refused, and nowhere else", () => {
    const note = (stderr: string, stdout = "") => withUnixSocketsBlockedNote({ stdout, stderr }).stderr !== stderr;
    for (const line of [
      "Error: listen EACCES: permission denied /tmp/omega-tmp-x/tsx-1000/12.pipe",
      "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
      "dial unix /var/run/docker.sock: socket: permission denied",
      "main: socket: Permission denied",
      "PermissionError: [Errno 13] Permission denied",
      "error creating /tmp/tmux-1000/default (Permission denied)"
    ]) expect(note(`first line\n${line}\n`), line).toBe(true);
    expect(note("", "listen EACCES: permission denied /x.pipe")).toBe(true);
    for (const line of [
      "cat: /etc/shadow: Permission denied",
      "PermissionError: [Errno 13] Permission denied: '/etc/x'",
      "Error: EACCES: permission denied, open '/etc/x'",
      "connect ECONNREFUSED 127.0.0.1:80",
      "the server will listen on a socket\ncat: x: Permission denied"
    ]) expect(note(line), line).toBe(false);
    expect(withUnixSocketsBlockedNote({ stdout: "", stderr: "listen EACCES" }).stderr).toMatch(/^listen EACCES\nomega: Unix sockets are blocked here, [^\n]*\n$/u);
  });
});
