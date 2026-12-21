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
  sandboxShellConfinementUnavailableError,
} from "./sandbox-shell-confinement.js";
import { buildLinuxLandlockCommand, probeLinuxLandlock } from "./sandbox-linux-landlock.js";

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
