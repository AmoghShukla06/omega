import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  LINUX_MOUNT_ISOLATED_SOCKET_CENSUS_ROOTS,
  LINUX_MOUNT_SOCKET_CENSUS_MAX_ENTRIES,
  LINUX_MOUNT_SOCKET_CENSUS_ROOTS,
  linuxMountCommand,
  linuxSocketCensusRefusal,
  planLinuxMountConfinement,
  probeLinuxMountConfinement,
  setLinuxSocketCensusTmpPrefixForTests,
} from "./sandbox-linux-mount-confinement.js";

const LINUX = process.platform === "linux";
const createdDirs: string[] = [];
const servers: Server[] = [];

async function scratch(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

async function listenSocket(socketPath: string): Promise<void> {
  const server = createNetServer((socket) => {
    socket.on("error", () => {});
    socket.end("pong");
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
}

// Other programs' and other test files' directories in /tmp are left out of the socket search.
setLinuxSocketCensusTmpPrefixForTests("omega-tmpfs-");
afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}, 30_000);

describe.runIf(LINUX)("Linux private /tmp tmpfs mount isolation", () => {
  it("excludes isolated tmpRoot from socket census even when tmpRoot exceeds 100k entries (100,001 entries scale check)", async () => {
    const syntheticTmp = await realpath(await mkdtemp(path.join(homedir(), ".omega-tmpfs-100k-")));
    createdDirs.push(syntheticTmp);
    const workspace = path.join(syntheticTmp, "workspace");
    const ownTemp = path.join(syntheticTmp, "own-tmp");
    mkdirSync(workspace);
    mkdirSync(ownTemp);

    // Populate 100,001 entries across 100 subdirectories (just over LINUX_MOUNT_SOCKET_CENSUS_MAX_ENTRIES = 100,000).
    const bucketCount = 100;
    const perBucket = 1000;
    let totalFiles = 0;
    for (let b = 0; b < bucketCount; b += 1) {
      const bucket = path.join(syntheticTmp, `b-${b}`);
      mkdirSync(bucket);
      for (let j = 0; j < perBucket; j += 1) {
        writeFileSync(path.join(bucket, `f-${j}`), "");
        totalFiles += 1;
      }
    }
    writeFileSync(path.join(syntheticTmp, "f-overflow"), "");
    totalFiles += 1;
    expect(totalFiles).toBeGreaterThan(LINUX_MOUNT_SOCKET_CENSUS_MAX_ENTRIES);

    // Without isolateTmp, walking syntheticTmp hits the 100k cap and reports incomplete.
    const unisolated = planLinuxMountConfinement({
      root: workspace,
      socketCensusRoots: [syntheticTmp],
    });
    expect(unisolated.socketCensusComplete).toBe(false);
    expect(linuxSocketCensusRefusal(unisolated.skipped)).toMatch(/ Cause: "[^"]+": the socket census stopped after 100000 entries/u);

    // With isolateTmp, syntheticTmp is never walked at all: O(1) and complete.
    const t0 = performance.now();
    const isolated = planLinuxMountConfinement({
      root: workspace,
      isolateTmp: true,
      tmpRoot: syntheticTmp,
      tmpKeep: [ownTemp],
      socketCensusRoots: [syntheticTmp],
    });
    const elapsedMs = performance.now() - t0;

    expect(isolated.socketCensusComplete).toBe(true);
    expect(isolated.tmpIsolation).toEqual({
      root: syntheticTmp,
      keep: [ownTemp, workspace].sort(),
    });
    expect(elapsedMs).toBeLessThan(100);
  }, 60_000);

  it("keeps isolated plan latency flat (within 2x) between 200 and 2,000 peer sandbox dirs", async () => {
    const buildTree = async (
      peerCount: number,
    ): Promise<{ tmpRoot: string; workspace: string; ownTemp: string }> => {
      const tmpRoot = await scratch(`omega-tmpfs-bench-${peerCount}-`);
      const workspace = path.join(tmpRoot, "ws");
      const ownTemp = path.join(tmpRoot, "own-tmp");
      await mkdir(workspace);
      await mkdir(ownTemp);
      const batch = 100;
      for (let i = 0; i < peerCount; i += batch) {
        const end = Math.min(i + batch, peerCount);
        await Promise.all(
          Array.from({ length: end - i }, async (_, offset) => {
            const peer = path.join(tmpRoot, `peer-${i + offset}`);
            await mkdir(peer);
            await writeFile(path.join(peer, "a.txt"), "x");
          }),
        );
      }
      return { tmpRoot, workspace, ownTemp };
    };

    const small = await buildTree(200);
    const large = await buildTree(2000);

    const measure = (tree: { tmpRoot: string; workspace: string; ownTemp: string }): number => {
      // Warmup
      planLinuxMountConfinement({
        root: tree.workspace,
        isolateTmp: true,
        tmpRoot: tree.tmpRoot,
        tmpKeep: [tree.ownTemp],
        socketCensusRoots: [tree.tmpRoot],
      });
      const rounds = 50;
      const t0 = performance.now();
      for (let i = 0; i < rounds; i += 1) {
        const plan = planLinuxMountConfinement({
          root: tree.workspace,
          isolateTmp: true,
          tmpRoot: tree.tmpRoot,
          tmpKeep: [tree.ownTemp],
          socketCensusRoots: [tree.tmpRoot],
        });
        expect(plan.socketCensusComplete).toBe(true);
      }
      return (performance.now() - t0) / rounds;
    };

    const smallAvg = measure(small);
    const largeAvg = measure(large);
    // Floor smallAvg at 0.2ms to avoid sub-millisecond timer jitter noise.
    expect(largeAvg).toBeLessThan(Math.max(smallAvg * 2, 2));
    expect(LINUX_MOUNT_ISOLATED_SOCKET_CENSUS_ROOTS).toEqual(["/run", "/var/run"]);
    expect(LINUX_MOUNT_SOCKET_CENSUS_ROOTS).toEqual(["/run", "/var/run", "/tmp"]);
  }, 30_000);

  it("hides host /tmp sockets and peer files inside a real Linux mount namespace while keeping workspace and sandbox temp dir usable", async () => {
    const probe = probeLinuxMountConfinement();
    if (!probe.ok) return;

    const syntheticTmp = await scratch("omega-tmpfs-live-");
    const workspace = path.join(syntheticTmp, "ws");
    const ownTemp = path.join(syntheticTmp, "own-tmp");
    const peerDir = path.join(syntheticTmp, "peer-secret");
    mkdirSync(workspace);
    mkdirSync(ownTemp);
    mkdirSync(peerDir);
    writeFileSync(path.join(workspace, "hello.txt"), "from-ws");
    writeFileSync(path.join(workspace, "secret.env"), "PROTECTED=1");
    writeFileSync(path.join(peerDir, "peer.txt"), "TOP_SECRET");
    const peerSock = path.join(peerDir, "daemon.sock");
    await listenSocket(peerSock);

    const plan = planLinuxMountConfinement({
      root: workspace,
      readOnlyPaths: ["secret.env"],
      isolateTmp: true,
      tmpRoot: syntheticTmp,
      tmpKeep: [ownTemp],
      socketCensusRoots: [syntheticTmp],
    });
    expect(plan.socketCensusComplete).toBe(true);
    expect(plan.tmpIsolation?.root).toBe(syntheticTmp);

    const probeJs = `
      const fs = require("node:fs");
      const net = require("node:net");
      const out = {
        wsRead: fs.readFileSync(${JSON.stringify(path.join(workspace, "hello.txt"))}, "utf8"),
        peerVisible: fs.existsSync(${JSON.stringify(path.join(peerDir, "peer.txt"))}),
        sockVisible: fs.existsSync(${JSON.stringify(peerSock)}),
        ownTmpWrite: (() => { fs.writeFileSync(${JSON.stringify(path.join(ownTemp, "out.txt"))}, "ok"); return true; })(),
        tmpfsEphemeral: (() => { fs.writeFileSync(${JSON.stringify(path.join(syntheticTmp, "ephemeral.txt"))}, "ephem"); return true; })(),
        roBlocked: (() => { try { fs.writeFileSync(${JSON.stringify(path.join(workspace, "secret.env"))}, "HACK"); return false; } catch { return true; } })()
      };
      const c = net.createConnection(${JSON.stringify(peerSock)});
      c.once("connect", () => { out.sockConnected = true; c.destroy(); console.log(JSON.stringify(out)); });
      c.once("error", (e) => { out.sockConnected = false; out.sockErr = e.code; console.log(JSON.stringify(out)); });
    `;
    const wrapped = linuxMountCommand(undefined, plan, probe, process.execPath, ["-e", probeJs], {
      unshare: probe.unshare,
    });
    const res = spawnSync(wrapped.command, wrapped.args, { encoding: "utf8", timeout: 15_000 });
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      wsRead: "from-ws",
      peerVisible: false,
      sockVisible: false,
      ownTmpWrite: true,
      tmpfsEphemeral: true,
      roBlocked: true,
      sockConnected: false,
      sockErr: "ENOENT",
    });
    // Host saw the write to ownTemp, but NOT the ephemeral write to the private tmpfs root.
    expect(readFileSync(path.join(ownTemp, "out.txt"), "utf8")).toBe("ok");
    expect(existsSync(path.join(syntheticTmp, "ephemeral.txt"))).toBe(false);
    expect(readFileSync(path.join(workspace, "secret.env"), "utf8")).toBe("PROTECTED=1");
  }, 30_000);

  it("LocalSandbox isolates host /tmp sockets with default private tempDirectory", async () => {
    const probe = probeLinuxMountConfinement();
    if (!probe.ok) return;

    const workspace = await scratch("omega-tmpfs-sb-ws-");
    const hostPeer = await scratch("omega-tmpfs-sb-peer-");
    const hostSock = path.join(hostPeer, "host.sock");
    await listenSocket(hostSock);

    const sandbox = new LocalSandbox({
      mode: "local",
      root: workspace,
      network: "none",
      confineShell: "auto",
    });
    try {
      const result = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          `
          const fs = require("node:fs");
          const out = {
            hostSockExists: fs.existsSync(${JSON.stringify(hostSock)}),
            tmpDirWritable: (() => { fs.writeFileSync(process.env.TMPDIR + "/probe.txt", "ok"); return true; })(),
            wsWritable: (() => { fs.writeFileSync(${JSON.stringify(path.join(workspace, "w.txt"))}, "ws"); return true; })()
          };
          console.log(JSON.stringify(out));
        `,
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        hostSockExists: false,
        tmpDirWritable: true,
        wsWritable: true,
      });
    } finally {
      await sandbox.dispose();
    }
  }, 30_000);

  it("blocks host /tmp Unix socket access even when caller supplies env.TMPDIR pointing at the host socket directory", async () => {
    const probe = probeLinuxMountConfinement();
    if (!probe.ok) return;

    const workspace = await scratch("omega-tmpfs-tmpdir-ws-");
    const hostPeer = await scratch("omega-tmpfs-tmpdir-host-");
    const hostSock = path.join(hostPeer, "host.sock");
    await listenSocket(hostSock);

    const sandbox = new LocalSandbox({
      mode: "local",
      root: workspace,
      network: "none",
      confineShell: "auto",
    });
    try {
      const result = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          `
          const net = require("node:net");
          const c = net.createConnection(${JSON.stringify(hostSock)});
          let data = "";
          c.setEncoding("utf8");
          c.on("data", (chunk) => { data += chunk; });
          c.once("end", () => {
            console.log(JSON.stringify({ connected: true, data }));
          });
          c.once("error", (err) => {
            console.log(JSON.stringify({ connected: false, code: err.code }));
          });
        `,
        ],
        env: { TMPDIR: hostPeer },
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        connected: boolean;
        code?: string;
        data?: string;
      };
      expect(parsed.connected).toBe(false);
      expect(["ENOENT", "ECONNREFUSED"]).toContain(parsed.code);
      expect(parsed.data).toBeUndefined();
    } finally {
      await sandbox.dispose();
    }
  }, 30_000);

  it("still censuses and hides sockets inside any kept non-workspace directory passed via tmpKeep", async () => {
    const syntheticTmp = await scratch("omega-tmpfs-kept-census-");
    const workspace = path.join(syntheticTmp, "ws");
    const keptDir = path.join(syntheticTmp, "kept-with-sock");
    mkdirSync(workspace);
    mkdirSync(keptDir);
    const keptSock = path.join(keptDir, "host.sock");
    await listenSocket(keptSock);

    const plan = planLinuxMountConfinement({
      root: workspace,
      isolateTmp: true,
      tmpRoot: syntheticTmp,
      tmpKeep: [keptDir],
      socketCensusRoots: [syntheticTmp],
    });
    expect(plan.socketCensusComplete).toBe(true);
    expect(plan.sockets).toContain(keptSock);
    expect(plan.hidden).toContain(keptSock);
  });

  it("admits operator policy env.TMPDIR under /tmp while still blocking host sockets inside it via census", async () => {
    const probe = probeLinuxMountConfinement();
    if (!probe.ok) return;

    const workspace = await scratch("omega-tmpfs-poltmp-ws-");
    const policyTmp = await scratch("omega-tmpfs-poltmp-dir-");
    const hostPeer = await scratch("omega-tmpfs-poltmp-peer-");
    const policySock = path.join(policyTmp, "host.sock");
    const peerSock = path.join(hostPeer, "peer.sock");
    await listenSocket(policySock);
    await listenSocket(peerSock);

    const sandbox = new LocalSandbox({
      mode: "local",
      root: workspace,
      network: "none",
      confineShell: "auto",
      env: { TMPDIR: policyTmp },
    });
    try {
      const result = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          `
          const fs = require("node:fs");
          const net = require("node:net");
          const path = require("node:path");
          fs.writeFileSync(path.join(process.env.TMPDIR, "t.txt"), "from-policy-tmp");
          const out = {
            wrotePolicyTmp: true,
            peerVisible: fs.existsSync(${JSON.stringify(peerSock)}),
          };
          const c = net.createConnection(${JSON.stringify(policySock)});
          let data = "";
          c.setEncoding("utf8");
          c.on("data", (chunk) => { data += chunk; });
          c.once("end", () => {
            console.log(JSON.stringify({ ...out, connected: true, data }));
          });
          c.once("error", (err) => {
            console.log(JSON.stringify({ ...out, connected: false, code: err.code }));
          });
        `,
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        wrotePolicyTmp: boolean;
        peerVisible: boolean;
        connected: boolean;
        code?: string;
        data?: string;
      };
      expect(parsed.wrotePolicyTmp).toBe(true);
      expect(parsed.peerVisible).toBe(false);
      expect(parsed.connected).toBe(false);
      expect(parsed.code).toBe("ECONNREFUSED");
      expect(parsed.data).toBeUndefined();
      expect(readFileSync(path.join(policyTmp, "t.txt"), "utf8")).toBe("from-policy-tmp");
    } finally {
      await sandbox.dispose();
    }
  }, 30_000);

  it("admits operator extraWritablePaths entries under /tmp while keeping other /tmp directories isolated and censusing kept sockets", async () => {
    const probe = probeLinuxMountConfinement();
    if (!probe.ok) return;

    const workspace = await scratch("omega-tmpfs-cache-ws-");
    const cacheDir = await scratch("omega-tmpfs-cache-dir-");
    const hostPeer = await scratch("omega-tmpfs-cache-peer-");
    const peerFile = path.join(hostPeer, "secret.txt");
    writeFileSync(peerFile, "nope");
    const cacheSock = path.join(cacheDir, "cache.sock");
    await listenSocket(cacheSock);

    const sandbox = new LocalSandbox({
      mode: "local",
      root: workspace,
      network: "none",
      confineShell: "auto",
      extraWritablePaths: [cacheDir],
    });
    try {
      const result = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          `
          const fs = require("node:fs");
          const net = require("node:net");
          fs.writeFileSync(${JSON.stringify(path.join(cacheDir, "cached.txt"))}, "hit");
          const out = {
            wroteCache: true,
            peerVisible: fs.existsSync(${JSON.stringify(peerFile)}),
          };
          const c = net.createConnection(${JSON.stringify(cacheSock)});
          c.once("connect", () => {
            c.destroy();
            console.log(JSON.stringify({ ...out, connected: true }));
          });
          c.once("error", (err) => {
            console.log(JSON.stringify({ ...out, connected: false, code: err.code }));
          });
        `,
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        wroteCache: boolean;
        peerVisible: boolean;
        connected: boolean;
        code?: string;
      };
      expect(parsed.wroteCache).toBe(true);
      expect(parsed.peerVisible).toBe(false);
      expect(parsed.connected).toBe(false);
      expect(parsed.code).toBe("ECONNREFUSED");
      expect(readFileSync(path.join(cacheDir, "cached.txt"), "utf8")).toBe("hit");
    } finally {
      await sandbox.dispose();
    }
  }, 30_000);

  it("shares /tmp across commands and keeps full /tmp socket census when extraWritablePaths names /tmp", async () => {
    const probe = probeLinuxMountConfinement();
    if (!probe.ok) return;

    const workspace = await scratch("omega-tmpfs-shared-ws-");
    const hostPeer = await scratch("omega-tmpfs-shared-peer-");
    const hostSock = path.join(hostPeer, "host.sock");
    await listenSocket(hostSock);
    const sharedFile = path.join(hostPeer, "persisted.txt");

    const sandbox = new LocalSandbox({
      mode: "local",
      root: workspace,
      network: "none",
      confineShell: "auto",
      extraWritablePaths: ["/tmp"],
    });
    try {
      const first = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          `
          const fs = require("node:fs");
          const net = require("node:net");
          fs.writeFileSync(${JSON.stringify(sharedFile)}, "persisted-across-runs");
          const c = net.createConnection(${JSON.stringify(hostSock)});
          c.once("connect", () => {
            c.destroy();
            console.log(JSON.stringify({ connected: true }));
          });
          c.once("error", (err) => {
            console.log(JSON.stringify({ connected: false, code: err.code }));
          });
        `,
        ],
      });
      expect(first.exitCode, first.stderr).toBe(0);
      const firstOut = JSON.parse(first.stdout.trim()) as { connected: boolean; code?: string };
      expect(firstOut.connected).toBe(false);
      expect(firstOut.code).toBe("ECONNREFUSED");

      const second = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          `
          const fs = require("node:fs");
          console.log(JSON.stringify({
            exists: fs.existsSync(${JSON.stringify(sharedFile)}),
            content: fs.readFileSync(${JSON.stringify(sharedFile)}, "utf8"),
          }));
        `,
        ],
      });
      expect(second.exitCode, second.stderr).toBe(0);
      expect(JSON.parse(second.stdout.trim())).toEqual({
        exists: true,
        content: "persisted-across-runs",
      });
    } finally {
      await sandbox.dispose();
    }
  }, 30_000);
});
