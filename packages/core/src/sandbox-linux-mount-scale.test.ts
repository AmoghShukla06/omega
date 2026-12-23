import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL,
  LINUX_MOUNT_SOCKET_CENSUS_ROOTS,
  linuxSocketCensusRefusal,
  planLinuxMountConfinement,
  setLinuxMountProbeForTests,
  setLinuxProcNetUnixPathForTests,
  setLinuxSocketCensusTmpPrefixForTests,
  setLinuxSocketCensusDirOwnerOverrideForTests
} from "./sandbox-linux-mount-confinement.js";

const LINUX = process.platform === "linux";
const createdDirs: string[] = [];
const servers: Server[] = [];

const OK_PROBE = {
  ok: true as const,
  mount: "/usr/bin/mount",
  setpriv: "/usr/bin/setpriv",
  shell: "/bin/sh",
  stat: "/usr/bin/stat",
  unshare: "/usr/bin/unshare"
};

async function scratch(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

async function homeScratch(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(homedir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

async function listenSocket(socketPath: string): Promise<void> {
  const server = createNetServer((socket) => {
    socket.on("error", () => {});
    socket.end("ok");
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
}

function staleSocket(socketPath: string): void {
  spawnSync(process.execPath, [
    "-e",
    `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, "SIGKILL"))`
  ]);
}

// Other programs' and other test files' directories in /tmp are left out of the socket search.
setLinuxSocketCensusTmpPrefixForTests("omega-scale-");
afterEach(async () => {
  setLinuxProcNetUnixPathForTests(undefined);
  setLinuxSocketCensusDirOwnerOverrideForTests(undefined);
  setLinuxMountProbeForTests(undefined);
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe.runIf(LINUX)("linux mount socket census scale and caching", () => {
  it("hides active host sockets under /tmp and caches repeated plans", async () => {
    const hostSockDir = await scratch("omega-scale-sock-");
    const hostSock = path.join(hostSockDir, "daemon.sock");
    await listenSocket(hostSock);
    const workspace = await scratch("omega-scale-ws-");

    const plan = planLinuxMountConfinement({
      root: workspace,
      socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
    });
    expect(plan.socketCensusComplete).toBe(true);
    expect(plan.sockets ?? []).toContain(hostSock);
    expect(plan.hidden).toContain(hostSock);

    // 50 repeated plans should stay fast (no full /tmp or /run readdir walk per command)
    const t0 = performance.now();
    for (let i = 0; i < 50; i += 1) {
      const next = planLinuxMountConfinement({
        root: workspace,
        socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
      });
      expect(next.socketCensusComplete).toBe(true);
      expect(next.sockets ?? []).toContain(hostSock);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(10_000);
  });

  it("keeps steady-state per-command plan time fast with 2,000 populated peer sandbox temp directories and still hides host sockets", async () => {
    const workspace = await scratch("omega-scale-ws-");

    const buildSyntheticRoot = async (sandboxCount: number): Promise<{ root: string; hostSock: string }> => {
      const dir = await scratch(`omega-scale-syn-${sandboxCount}-`);
      const hostSock = path.join(dir, "host-daemon.sock");
      await listenSocket(hostSock);
      const batchSize = 100;
      for (let i = 0; i < sandboxCount; i += batchSize) {
        const end = Math.min(i + batchSize, sandboxCount);
        await Promise.all(
          Array.from({ length: end - i }, async (_, offset) => {
            const sub = path.join(dir, `omega-tmp-peer-${i + offset}`);
            await mkdir(sub);
            await writeFile(path.join(sub, "f1.txt"), "x");
            await writeFile(path.join(sub, "f2.txt"), "y");
            await writeFile(path.join(sub, "f3.txt"), "z");
          })
        );
      }
      return { root: dir, hostSock };
    };

    const large = await buildSyntheticRoot(2000);

    // Cold walk populates the incremental per-child directory-stat cache
    const tCold0 = performance.now();
    const pLarge = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [large.root] });
    const coldMs = performance.now() - tCold0;
    expect(pLarge.socketCensusComplete).toBe(true);
    expect(pLarge.sockets ?? []).toContain(large.hostSock);
    expect(pLarge.hidden).toContain(large.hostSock);

    // Measure 25 steady-state per-command plans at 2,000 peer dirs (verifying every dir stamp, zero readdirSync)
    // The steady state checks one stamp per peer directory, so its floor is one stat of each, timed here on the same
    // host under the same load. A fixed bound in milliseconds measures the host instead: a loaded CI runner spends
    // 10-20 ms on these 2,000 stats alone, and a mean over 25 rounds crossed 15 ms with no change to the census.
    const peers = readdirSync(large.root);
    let statPassMs = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      for (const name of peers) statSync(path.join(large.root, name));
      statPassMs = Math.min(statPassMs, performance.now() - t0);
    }
    const rounds = 25;
    const samples: number[] = [];
    for (let i = 0; i < rounds; i += 1) {
      const t0 = performance.now();
      const next = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [large.root] });
      samples.push(performance.now() - t0);
      expect(next.socketCensusComplete).toBe(true);
      expect(next.sockets ?? []).toContain(large.hostSock);
    }
    const medianMs = [...samples].sort((a, b) => a - b)[Math.floor(rounds / 2)]!;
    const seen = `stat pass ${statPassMs.toFixed(1)} ms, cold plan ${coldMs.toFixed(1)} ms, per-round plan ms: ${samples.map((ms) => ms.toFixed(1)).join(", ")}`;
    // Cached: a few stats' worth of work per directory at most, and far below the cold walk that lists every directory.
    expect(medianMs, seen).toBeLessThan(4 * statPassMs + 5);
    expect(medianMs, seen).toBeLessThan(coldMs / 3);
  });

  it("fails closed (socketCensusComplete: false) and refuses confinement when a reachable child directory is unreadable", async () => {
    if (process.getuid?.() === 0) return;
    const census = await homeScratch(".omega-scale-unreadable-child-");
    const locked = path.join(census, "locked");
    const nestedParent = path.join(census, "nested");
    const searchOnly = path.join(nestedParent, "search-only");
    await mkdir(locked);
    await mkdir(searchOnly, { recursive: true });
    const workspace = await scratch("omega-scale-ws-");

    // Warm the cache while readable: normal readable roots remain complete.
    const warm = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
    expect(warm.socketCensusComplete).toBe(true);

    // 1. Caller-owned mode-0000 direct child directory fails closed and is recorded in skipped.
    await chmod(locked, 0o000);
    try {
      const planLocked = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
      expect(planLocked.socketCensusComplete).toBe(false);
      expect(planLocked.skipped.some((entry) => entry.path === locked)).toBe(true);
      expect(linuxSocketCensusRefusal(planLocked.skipped)).toBe(
        `${LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL} Cause: ${JSON.stringify(locked)}: the directory cannot be listed by this user, and a command could still reach a socket in it.`
      );
    } finally {
      await chmod(locked, 0o700).catch(() => {});
    }

    // Recovers cleanly once readable again (incomplete census is never cached).
    const recovered = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
    expect(recovered.socketCensusComplete).toBe(true);

    // 2. Execute-only (0111) nested child directory fails closed too (traversable without listing).
    await chmod(searchOnly, 0o111);
    try {
      const planSearchOnly = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
      expect(planSearchOnly.socketCensusComplete).toBe(false);
      expect(planSearchOnly.skipped.some((entry) => entry.path === searchOnly)).toBe(true);
    } finally {
      await chmod(searchOnly, 0o700).catch(() => {});
    }

    // 3. LocalSandbox refuses command execution when a reachable kept /tmp dir contains an unreadable child.
    setLinuxMountProbeForTests(OK_PROBE);
    const keptTmpDir = await scratch("omega-scale-kept-child-");
    const keptLockedChild = path.join(keptTmpDir, "locked-child");
    await mkdir(keptLockedChild);
    await chmod(keptLockedChild, 0o000);
    const sandbox = new LocalSandbox({
      mode: "local",
      root: workspace,
      network: "full",
      confineShell: "auto",
      extraWritablePaths: [keptTmpDir]
    });
    try {
      const refused = sandbox.run({ command: process.execPath, args: ["-e", "process.exit(0)"] });
      await expect(refused).rejects.toThrow(LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL);
      await expect(refused).rejects.toThrow(JSON.stringify(keptLockedChild));
    } finally {
      await chmod(keptLockedChild, 0o700).catch(() => {});
      await sandbox.dispose();
    }
  });

  it("the refusal names the directory that stopped the census, not one the census may leave out, on one line whatever its name holds", () => {
    const leftOut = { path: "/run/lvm", reason: "the directory cannot be listed by this user, so a socket in it is not found by the census" };
    expect(linuxSocketCensusRefusal([leftOut])).toBe(LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL);
    const blocking = { path: "/tmp/a\n\u001b[2J\u202eb", reason: "the directory cannot be listed by this user, and a command could still reach a socket in it" };
    expect(linuxSocketCensusRefusal([leftOut, blocking])).toBe(`${LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL} Cause: "/tmp/a??[2J?b" (not the exact name: cut at 300 characters, or ? stands for a character left out): ${blocking.reason}.`);
    // A copied name runs nothing in a shell, where double quotes still expand.
    const named = linuxSocketCensusRefusal([{ ...blocking, path: "/tmp/$(id)`id`\\\"x" }]);
    expect(named).toContain('Cause: "/tmp/?(id)?id???x" (not the exact name');
    expect(linuxSocketCensusRefusal([{ ...blocking, path: `/tmp/${"x".repeat(400)}` }])).toMatch(/Cause: "\/tmp\/x{295}" \(not the exact name/);
  });

  it("fails closed (socketCensusComplete: false) and refuses confinement when a reachable census root itself cannot be listed", async () => {
    if (process.getuid?.() === 0) return;
    const census = await homeScratch(".omega-scale-unlistable-root-");
    const workspace = await scratch("omega-scale-ws-");

    // Warm the cache while readable.
    const warm = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
    expect(warm.socketCensusComplete).toBe(true);

    // Mode 0000 and mode 0111 unlistable census roots both fail closed and are reported in skipped.
    for (const mode of [0o000, 0o111]) {
      await chmod(census, mode);
      try {
        const plan = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
        expect(plan.socketCensusComplete).toBe(false);
        expect(plan.skipped.some((entry) => entry.path === census)).toBe(true);
      } finally {
        await chmod(census, 0o700).catch(() => {});
      }
    }

    // Recovers cleanly once readable again, and absent (ENOENT) roots remain benign.
    const recovered = planLinuxMountConfinement({
      root: workspace,
      socketCensusRoots: [census, path.join(census, "does-not-exist")]
    });
    expect(recovered.socketCensusComplete).toBe(true);

    // LocalSandbox refuses command execution when an operator-kept /tmp census root itself is unlistable.
    setLinuxMountProbeForTests(OK_PROBE);
    const lockedRoot = await scratch("omega-scale-kept-root-");
    await chmod(lockedRoot, 0o000);
    const sandbox = new LocalSandbox({
      mode: "local",
      root: workspace,
      network: "full",
      confineShell: "auto",
      extraWritablePaths: [lockedRoot]
    });
    try {
      await expect(
        sandbox.run({ command: process.execPath, args: ["-e", "process.exit(0)"] })
      ).rejects.toThrow(LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL);
    } finally {
      await chmod(lockedRoot, 0o700).catch(() => {});
      await sandbox.dispose();
    }
  });

  it("hides /proc/net/unix sockets under a non-owned 0711 child directory when /proc/net/unix is readable, and fails closed when unreadable or caller-owned", async () => {
    if (process.getuid?.() === 0) return;
    const census = await homeScratch(".omega-scale-nonowned-0711-");
    const nonOwnedChild = path.join(census, "containerd");
    const callerOwnedChild = path.join(census, "caller-owned");
    await mkdir(nonOwnedChild);
    await mkdir(callerOwnedChild);
    const firstSock = path.join(nonOwnedChild, "containerd.sock");
    const secondSock = path.join(nonOwnedChild, "shim.sock");
    await listenSocket(firstSock);
    await listenSocket(secondSock);
    const workspace = await scratch("omega-scale-ws-");
    const fakeProcDir = await scratch("omega-scale-nonowned-proc-");
    const procFile = path.join(fakeProcDir, "unix");
    const missingProcFile = path.join(fakeProcDir, "missing-unix");

    // Simulate a root-owned 0711 directory (traversable X_OK, unlistable EACCES, uid 0 != callerUid).
    await chmod(nonOwnedChild, 0o111);
    setLinuxSocketCensusDirOwnerOverrideForTests({ [nonOwnedChild]: 0 });

    try {
      // 1. Healthy /proc/net/unix read: socket under the non-owned 0711 child is hidden and census stays complete.
      await writeFile(
        procFile,
        `Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 12345 ${firstSock}\n`
      );
      setLinuxProcNetUnixPathForTests(procFile);
      const planOk = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
      expect(planOk.socketCensusComplete).toBe(true);
      expect(planOk.sockets ?? []).toContain(firstSock);
      expect(planOk.hidden).toContain(firstSock);
      expect(planOk.skipped.some((entry) => entry.path === nonOwnedChild)).toBe(true);

      // 1b. After warming the cache, a newly reported socket in /proc/net/unix under the non-owned 0711 child is immediately discovered and hidden.
      await writeFile(
        procFile,
        [
          "Num       RefCount Protocol Flags    Type St Inode Path",
          `0000000000000000: 00000002 00000000 00010000 0001 01 12345 ${firstSock}`,
          `0000000000000001: 00000002 00000000 00010000 0001 01 12346 ${secondSock}`
        ].join("\n") + "\n"
      );
      const planUpdated = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
      expect(planUpdated.socketCensusComplete).toBe(true);
      expect(planUpdated.sockets ?? []).toContain(firstSock);
      expect(planUpdated.sockets ?? []).toContain(secondSock);
      expect(planUpdated.hidden).toContain(secondSock);

      // 2. Unreadable /proc/net/unix (truncated in-place while cache is warm, or missing): non-owned 0711 child fails closed.
      await writeFile(procFile, "");
      const planProcTruncatedWarm = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
      expect(planProcTruncatedWarm.socketCensusComplete).toBe(false);
      expect(planProcTruncatedWarm.skipped.some((entry) => entry.path === nonOwnedChild)).toBe(true);

      setLinuxProcNetUnixPathForTests(missingProcFile);
      const planProcMissing = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
      expect(planProcMissing.socketCensusComplete).toBe(false);
      expect(planProcMissing.skipped.some((entry) => entry.path === nonOwnedChild)).toBe(true);

      // 2b. LocalSandbox refuses command execution when a non-owned 0711 child cannot be verified via /proc/net/unix.
      setLinuxMountProbeForTests(OK_PROBE);
      const keptTmpDir = await scratch("omega-scale-kept-nonowned-");
      const keptNonOwned = path.join(keptTmpDir, "containerd");
      await mkdir(keptNonOwned);
      await chmod(keptNonOwned, 0o111);
      setLinuxSocketCensusDirOwnerOverrideForTests({ [nonOwnedChild]: 0, [keptNonOwned]: 0 });
      // network "full", as in the other refusal cases: network "none" needs an unprivileged network namespace,
      // which a host with kernel.apparmor_restrict_unprivileged_userns=1 (Ubuntu 24.04) refuses before the census runs.
      const sandbox = new LocalSandbox({
        mode: "local",
        root: workspace,
        network: "full",
        confineShell: "auto",
        extraWritablePaths: [keptTmpDir]
      });
      try {
        await expect(
          sandbox.run({ command: process.execPath, args: ["-e", "process.exit(0)"] })
        ).rejects.toThrow(LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL);
      } finally {
        await chmod(keptNonOwned, 0o700).catch(() => {});
        await sandbox.dispose();
      }

      // 3. Caller-owned 0111 and 0000 children STILL fail closed even when /proc/net/unix read succeeds.
      await writeFile(
        procFile,
        `Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 12345 ${firstSock}\n`
      );
      setLinuxProcNetUnixPathForTests(procFile);
      setLinuxSocketCensusDirOwnerOverrideForTests({ [nonOwnedChild]: 0 });
      for (const mode of [0o111, 0o000]) {
        await chmod(callerOwnedChild, mode);
        try {
          const planCallerOwned = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
          expect(planCallerOwned.socketCensusComplete).toBe(false);
          expect(planCallerOwned.skipped.some((entry) => entry.path === callerOwnedChild)).toBe(true);
        } finally {
          await chmod(callerOwnedChild, 0o700).catch(() => {});
        }
      }
    } finally {
      await chmod(nonOwnedChild, 0o700).catch(() => {});
      await chmod(callerOwnedChild, 0o700).catch(() => {});
    }
  });

  it("hides a /tmp socket, its hard link, and a relative-path-bound socket even after warming the census cache", async () => {
    const workspace = await scratch("omega-scale-ws-");
    const preExistingDir = await scratch("omega-scale-existing-");
    const sockDir = await scratch("omega-scale-hardlink-src-");
    const sockPath = path.join(sockDir, "daemon.sock");
    await listenSocket(sockPath);

    const warm = planLinuxMountConfinement({
      root: workspace,
      socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
    });
    expect(warm.socketCensusComplete).toBe(true);
    expect(warm.sockets ?? []).toContain(sockPath);

    const hardLinkPath = path.join(preExistingDir, "alias.sock");
    await link(sockPath, hardLinkPath);

    const relSockName = "rel-bound.sock";
    const relSockPath = path.join(preExistingDir, relSockName);
    const prevCwd = process.cwd();
    try {
      process.chdir(preExistingDir);
      await listenSocket("./" + relSockName);
    } finally {
      process.chdir(prevCwd);
    }

    const plan = planLinuxMountConfinement({
      root: workspace,
      socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
    });
    expect(plan.socketCensusComplete).toBe(true);
    expect(plan.sockets ?? []).toContain(sockPath);
    expect(plan.hidden).toContain(sockPath);
    expect(plan.sockets ?? []).toContain(hardLinkPath);
    expect(plan.hidden).toContain(hardLinkPath);
    expect(plan.sockets ?? []).toContain(relSockPath);
    expect(plan.hidden).toContain(relSockPath);
  });

  it("catches hard links, symlinks, cross-netns sockets, and deeply nested sockets inside peer dirs when >= 80 peers exist after warming cache", async () => {
    const workspace = await scratch("omega-scale-ws-");
    const rootDir = await scratch("omega-scale-80peers-");
    const sockSrcDir = await scratch("omega-scale-80peers-src-");
    const srcSock = path.join(sockSrcDir, "daemon.sock");
    await listenSocket(srcSock);

    const peerDirs: string[] = [];
    for (let i = 0; i < 80; i += 1) {
      const sub = path.join(rootDir, `omega-tmp-peer-${i}`);
      await mkdir(sub);
      peerDirs.push(sub);
    }
    // Create 8 nested subdirs inside peer 78 to verify every nested dir is stat-checked (no cap)
    const nestedDirs: string[] = [];
    for (let j = 0; j < 8; j += 1) {
      const nested = path.join(peerDirs[78]!, `nested-${j}`);
      await mkdir(nested);
      nestedDirs.push(nested);
    }

    // Use a healthy, unchanging /proc/net/unix table so any bypass relying on /proc/net/unix stability would fail
    const fakeDir = await scratch("omega-scale-proc-80-");
    const validProc = path.join(fakeDir, "unix-valid");
    await writeFile(
      validProc,
      `Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 12345 ${srcSock}\n`
    );
    setLinuxProcNetUnixPathForTests(validProc);

    // Warm the census cache BEFORE creating any sockets inside peer dirs 75..78
    const warm = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [rootDir] });
    expect(warm.socketCensusComplete).toBe(true);

    // 1. Hard link inside peer #75 (beyond 64)
    const hardLinkSock = path.join(peerDirs[75]!, "alias.sock");
    await link(srcSock, hardLinkSock);

    // 2. Symlink inside peer #76 (beyond 64)
    const symlinkSock = path.join(peerDirs[76]!, "link.sock");
    await symlink(srcSock, symlinkSock);

    // 3. Cross-netns / stale socket (absent from /proc/net/unix) inside peer #77 (beyond 64)
    const crossNsSock = path.join(peerDirs[77]!, "cross-netns.sock");
    staleSocket(crossNsSock);

    // 4. Nested socket inside peer #78's 8th nested subdir (beyond 4)
    const nestedSock = path.join(nestedDirs[7]!, "deep.sock");
    staleSocket(nestedSock);

    // Immediately re-plan within TTL — MUST discover and hide ALL FOUR with zero bypass window
    // (symlinkSock resolves via realpath to srcSock in plan.sockets/plan.hidden)
    const after = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [rootDir] });
    expect(after.socketCensusComplete).toBe(true);
    for (const sock of [hardLinkSock, srcSock, crossNsSock, nestedSock]) {
      expect(after.sockets ?? []).toContain(sock);
      expect(after.hidden).toContain(sock);
    }
  });

  it("discovers /tmp sockets absent from /proc/net/unix even when /proc/net/unix is empty, header-only, or from another netns", async () => {
    const workspace = await scratch("omega-scale-ws-");
    const sockDir = await scratch("omega-scale-crossns-");
    const unseenSock = path.join(sockDir, "other-netns.sock");
    staleSocket(unseenSock);
    const fakeDir = await scratch("omega-scale-proc-");

    const emptyProc = path.join(fakeDir, "unix-empty");
    await writeFile(emptyProc, "");
    setLinuxProcNetUnixPathForTests(emptyProc);
    const planEmpty = planLinuxMountConfinement({
      root: workspace,
      socketCensusRoots: [tmpdir()]
    });
    expect(planEmpty.socketCensusComplete).toBe(true);
    expect(planEmpty.sockets ?? []).toContain(unseenSock);
    expect(planEmpty.hidden).toContain(unseenSock);

    const headerOnlyProc = path.join(fakeDir, "unix-header-only");
    await writeFile(headerOnlyProc, "Num       RefCount Protocol Flags    Type St Inode Path\n");
    setLinuxProcNetUnixPathForTests(headerOnlyProc);
    const planHeaderOnly = planLinuxMountConfinement({
      root: workspace,
      socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
    });
    expect(planHeaderOnly.socketCensusComplete).toBe(true);
    expect(planHeaderOnly.sockets ?? []).toContain(unseenSock);
    expect(planHeaderOnly.hidden).toContain(unseenSock);

    const otherNsProc = path.join(fakeDir, "unix-other-ns");
    await writeFile(
      otherNsProc,
      "Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 12345 /run/other.sock\n"
    );
    setLinuxProcNetUnixPathForTests(otherNsProc);
    const planOtherNs = planLinuxMountConfinement({
      root: workspace,
      socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
    });
    expect(planOtherNs.socketCensusComplete).toBe(true);
    expect(planOtherNs.sockets ?? []).toContain(unseenSock);
    expect(planOtherNs.hidden).toContain(unseenSock);
  });

  it("re-walks a directory changed in the same timestamp tick as its cached stamp (a hard link made right after warming)", async () => {
    const workspace = await scratch("omega-scale-ws-");
    const sockDir = await scratch("omega-scale-racy-src-");
    const sockPath = path.join(sockDir, "daemon.sock");
    await listenSocket(sockPath);
    const misses: number[] = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const rootDir = await scratch("omega-scale-racy-");
      const sub = path.join(rootDir, "sub");
      // Change sub, stamp it, and change it again within a few microseconds: inode times move in coarse kernel ticks, so the
      // second change usually leaves mtime and ctime as the stamp saw them.
      mkdirSync(sub);
      writeFileSync(path.join(sub, "f.txt"), "x");
      planLinuxMountConfinement({ root: workspace, socketCensusRoots: [rootDir] });
      const alias = path.join(sub, "alias.sock");
      linkSync(sockPath, alias);
      const plan = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [rootDir] });
      if (!(plan.sockets ?? []).includes(alias) || !plan.hidden.includes(alias)) misses.push(attempt);
    }
    expect(misses).toEqual([]);
  });
});
