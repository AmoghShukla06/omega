import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox } from "./sandbox.js";

/**
 * LIVE Docker behaviour of DockerSandbox (opt-in: OMEGA_SANDBOX_DOCKER_LIVE=1, needs Colima/Docker and the
 * alpine:3.19 image). Checks what the policy promises from inside a real container: no network, env
 * scoped, memory bounded, timeout kills, files stay inside the mounted root, and nothing is left behind.
 */
// If the host docker socket is down but the Colima VM is up, point DOCKER_HOST at a tunnel to the VM socket.
const live = process.env["OMEGA_SANDBOX_DOCKER_LIVE"] === "1";
const IMAGE = "alpine:3.19";
let root: string;

/** Containers (any state) that mount THIS file's root; another lane's alpine containers are never counted. */
function leftovers(): string[] {
  return execFileSync("docker", ["ps", "-a", "-q", "--no-trunc", "--filter", `volume=${path.resolve(root)}`], { encoding: "utf8" }).split("\n").filter(Boolean);
}
function sandbox(extra: Record<string, unknown> = {}): DockerSandbox {
  return new DockerSandbox({
    mode: "docker", image: IMAGE, root, network: "none", inheritEnv: false,
    memory: "64m", cpus: 0.5, timeoutMs: 20_000, ...extra
  } as never);
}

// A real container start is not a 5 s operation on a shared or tunnelled daemon; the commands inside carry their own
// 20 s policy timeout, so the test budget must outlast them (cleanup inside a test can take as long again).
describe.skipIf(!live)("DockerSandbox (live container)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    const base = path.join(process.cwd(), "..", "..", ".omega", "tmp", "sandbox-tests");
    await mkdir(base, { recursive: true });
    root = await mkdtemp(path.join(base, "omega-mh-safety-"));
    // On a userns-remapped daemon the container user is a different host user, so DockerSandbox refuses a private
    // root there; open it to others so these checks run on remapped and ordinary daemons alike.
    await chmod(root, 0o777);
  });
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("has no network, passes only the named env, and runs as the policy says", async () => {
    process.env["OMEGA_MH_HOST_SECRET"] = "host-secret-value";
    try {
      const s = sandbox({ env: { PLAIN: "yes" } });
      const env = await s.run({ command: "sh", args: ["-c", "echo plain=$PLAIN secret=${OMEGA_MH_HOST_SECRET:-absent}"] });
      expect(env.stdout.trim()).toBe("plain=yes secret=absent");
      const net = await s.run({ command: "sh", args: ["-c", "wget -q -T 3 -O- http://1.1.1.1 >/dev/null 2>&1; echo rc=$?"] });
      expect(net.stdout.trim()).not.toBe("rc=0");
    } finally { delete process.env["OMEGA_MH_HOST_SECRET"]; }
  });

  it("secretEnv and inheritEnv:true deliver the host variable VALUE into the container; unlisted ones stay out", async () => {
    process.env["OMEGA_MH_SECRET_ENV"] = "secret-env-value";
    process.env["OMEGA_MH_INHERITED"] = "inherited-value";
    try {
      const probe = { command: "sh", args: ["-c", "echo s=${OMEGA_MH_SECRET_ENV:-absent} i=${OMEGA_MH_INHERITED:-absent}"] };
      expect((await sandbox({ secretEnv: ["OMEGA_MH_SECRET_ENV"] }).run(probe)).stdout.trim()).toBe("s=secret-env-value i=absent");
      expect((await sandbox({ inheritEnv: true }).run(probe)).stdout.trim()).toBe("s=secret-env-value i=inherited-value");
    } finally { delete process.env["OMEGA_MH_SECRET_ENV"]; delete process.env["OMEGA_MH_INHERITED"]; }
  });

  it("a file written inside the container appears in the root, and a host file written through the sandbox is visible inside", async () => {
    const s = sandbox();
    await s.writeFile("from-host.txt", "hello");
    const seen = await s.run({ command: "cat", args: ["from-host.txt"] });
    expect(seen.stdout).toBe("hello");
    await s.run({ command: "sh", args: ["-c", "echo made-in-container > made.txt"] });
    expect((await readFile(path.join(root, "made.txt"), "utf8")).trim()).toBe("made-in-container");
  });

  it("refuses to read or write outside the root through the file API", async () => {
    const s = sandbox();
    await expect(s.readFile("../outside.txt")).rejects.toThrow();
    await expect(s.writeFile("../outside.txt", "x")).rejects.toThrow();
  });

  it("kills a command at its timeout and leaves no container behind", async () => {
    const t0 = Date.now();
    const r = await sandbox({ timeoutMs: 2000 }).run({ command: "sh", args: ["-c", "echo started; sleep 60"] });
    expect(r.timedOut).toBe(true);
    expect(r.stdout).toContain("started");
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it("an abort cancels a running container run and cleans up", async () => {
    const controller = new AbortController();
    // Abort only once the command runs in its container: it says so in the mounted root.
    const running = sandbox().run({ command: "sh", args: ["-c", "echo up > running.txt; sleep 60"], signal: controller.signal });
    await expect.poll(() => readFile(path.join(root, "running.txt"), "utf8").catch(() => ""), { timeout: 20_000 }).toBe("up\n");
    expect(leftovers()).toHaveLength(1);
    controller.abort();
    expect((await running).cancelled).toBe(true);
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it("the memory limit is enforced: allocating past it is killed, and the same line works with more memory", async () => {
    const line = { command: "sh", args: ["-c", "x=$(head -c 150000000 /dev/zero | tr '\\0' 'x'); echo len=${#x}"] };
    const limited = await sandbox().run(line);
    expect(limited.exitCode).not.toBe(0);
    expect(limited.stdout).not.toContain("len=150000000");
    expect((await sandbox({ memory: "1g" }).run(line)).stdout).toContain("len=150000000");
  }, 60_000);

  it("a command off the allowlist never starts a container, nor does a program inside a shell line", async () => {
    const s = sandbox({ commandAllowlist: ["sh", "cat"] });
    await expect(s.run({ command: "wget", args: ["x"] })).rejects.toThrow(/not in commandAllowlist: wget/u);
    await expect(s.run({ command: "sh", args: ["-c", "echo made > off-list.txt; sleep 1"] })).rejects.toThrow(/not in commandAllowlist: sleep/u);
    await expect(readFile(path.join(root, "off-list.txt"))).rejects.toThrow(/ENOENT/u);
    expect(leftovers()).toEqual([]);
  });
});
