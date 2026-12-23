/**
 * The Linux fallback launcher for orchestration scripts: a Docker container of a node image pinned by digest.
 *
 * `docker run --rm -i --label omega.orchestration=1 --label omega.orchestration.deadline=<monotonic ms>
 * --label omega.orchestration.clock=<clock id> --hostname
 * omega-orchestration --dns 127.0.0.1 --dns-search . --pull never --network none --read-only --cap-drop ALL
 * --security-opt no-new-privileges --security-opt seccomp=<profile> --pids-limit --memory --memory-swap --cpus 1 --ulimit nofile/nproc/cpu/core/msgqueue
 * --user 65534:65534 --ipc none --log-driver none --entrypoint /usr/bin/env <image> -i /usr/bin/prlimit --as=<bytes>
 * -- /usr/local/bin/node <flags> -e <bootstrap>`. No `--privileged`, no volume, no bind and no docker.sock reach the
 * container. `env -i` empties the container env and the script bytes travel over stdin only.
 *
 * The seccomp profile denies by default (EPERM) and allows an explicit list of the calls node needs to start and
 * run. It leaves out fork and vfork, every socket call, namespace, mount, ptrace, bpf, keyring, io_uring, memfd and
 * module calls. `clone` is allowed only with CLONE_THREAD set and no namespace flag, so node can start threads but
 * cannot start a process; `clone3` fails with ENOSYS so glibc falls back to `clone`.
 *
 * Docker has no `--ulimit as`, so RLIMIT_AS is set by `prlimit` inside the container before node starts. RLIMIT_NPROC
 * counts every process of uid 65534 on the host, so its value is a host-wide bound; the per-container bound on tasks
 * is the cgroup pids limit, and the seccomp profile denies process creation outright.
 *
 * Docker has no `--die-with-parent`: a child that ignores the end of its stdin outlives a parent that is killed hard,
 * and RLIMIT_CPU does not end an idle process. Each container carries a monotonic deadline label (launch time
 * plus the run wall-clock allowance plus a margin). Before probing, the launcher sweeps expired containers with
 * the Omega name prefix and a deadline from the same Linux boot and time namespace. If no later probe shares
 * that clock and Docker daemon, orphaned containers may need manual cleanup.
 *
 * The container gets a fixed hostname and a resolv.conf with only a loopback nameserver and no search domain, so it
 * does not read the host's DNS search domains or its own container id.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ORCHESTRATION_CHILD_OS_LIMITS, ORCHESTRATION_CHILD_WALL_CLOCK_MS } from "./orchestration-script-limits.js";
import type {
  OrchestrationLaunchCommand,
  OrchestrationLaunchSpec,
  OrchestrationLauncher,
  OrchestrationOsLimits
} from "./orchestration-script-launcher.js";
import { regExpTest } from "../own-fields.js";
import { containerRuntimePreference, usableContainerRuntime, type ContainerRuntime } from "@omega/core";

/** The node image the container runs: node 22.18.0 bookworm-slim, pinned by its multi-arch index digest. */
export const ORCHESTRATION_DOCKER_IMAGE = "node@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e";

/** The directories searched for Docker-compatible CLIs, in order. PATH is not consulted. */
export const ORCHESTRATION_DOCKER_SEARCH_DIRS: readonly string[] = Object.freeze(["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"]);

/** The PATH given to the docker CLI. */
export const ORCHESTRATION_DOCKER_CLIENT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** The variables copied from this process's env to the docker CLI's env when set; nothing else is passed. */
export const ORCHESTRATION_DOCKER_CLIENT_ENV_KEYS: readonly string[] = Object.freeze([
  "HOME",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY"
]);

/** The uid and gid of the container process (`nobody` in the image). */
export const ORCHESTRATION_DOCKER_USER = "65534:65534";

/**
 * RLIMIT_NPROC for the container process. The kernel counts every task of uid 65534 on the host against it,
 * including other orchestration containers, so it is a host-wide ceiling sized for several concurrent runs; the
 * per-container bound is `--pids-limit`.
 */
export const ORCHESTRATION_DOCKER_NPROC = 256;

/** The prefix of each orchestration container name; the sweep filters by it as well as by labels. */
const ORCHESTRATION_DOCKER_NAME_PREFIX = "omega-orchestration-";

/** The label every orchestration container carries, with the value `1`; the sweep requires it. */
export const ORCHESTRATION_DOCKER_LABEL = "omega.orchestration";

/** The label that holds a container's deadline in monotonic milliseconds. */
export const ORCHESTRATION_DOCKER_DEADLINE_LABEL = "omega.orchestration.deadline";

/** The label that identifies the clock that set the deadline. */
export const ORCHESTRATION_DOCKER_CLOCK_LABEL = "omega.orchestration.clock";

/**
 * Identifies the Linux boot and time namespace so the sweep compares deadlines only on a common clock, even if
 * several clients share a Docker daemon. If the clock cannot be identified, the probe skips the sweep.
 */
export function orchestrationDockerClockId(): string | undefined {
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const namespace = /^time:\[(\d+)\]$/u.exec(readlinkSync("/proc/self/ns/time"))?.[1];
    if (namespace !== undefined && regExpTest(/^[0-9a-f-]{36}$/u, boot)) return `${boot}-${namespace}`;
  } catch {
    // Without a comparable clock origin, only per-launch cleanup is safe.
  }
  return undefined;
}

/** Linux monotonic milliseconds, shared by processes in the same boot and time namespace. */
export function orchestrationDockerMonotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

/** Added to the run wall clock to form a container's deadline, so the host's own watchdog acts first. */
export const ORCHESTRATION_DOCKER_DEADLINE_MARGIN_MS = 2 * 60_000;

/** The hostname of the container, in place of its container id. */
export const ORCHESTRATION_DOCKER_HOSTNAME = "omega-orchestration";

/** The node binary inside the image. */
export const ORCHESTRATION_DOCKER_NODE_PATH = "/usr/local/bin/node";

/** The program that empties the env inside the container; it is the container entrypoint. */
export const ORCHESTRATION_DOCKER_ENV_PATH = "/usr/bin/env";

/** The util-linux prlimit inside the image; it sets RLIMIT_AS, which `docker run --ulimit` does not support. */
export const ORCHESTRATION_DOCKER_PRLIMIT_PATH = "/usr/bin/prlimit";

/** How the docker launcher enforces each OS limit. */
export const ORCHESTRATION_DOCKER_ENFORCEMENT: Readonly<Record<keyof OrchestrationOsLimits, string>> = Object.freeze({
  cpuSeconds: "RLIMIT_CPU via docker --ulimit cpu",
  addressSpaceBytes: "RLIMIT_AS via /usr/bin/prlimit --as inside the container (docker run has no --ulimit as)",
  openFiles: "RLIMIT_NOFILE via docker --ulimit nofile",
  processes:
    `cgroup pids.max via docker --pids-limit; seccomp denies fork, vfork, clone without CLONE_THREAD and clone3; RLIMIT_NPROC ${ORCHESTRATION_DOCKER_NPROC} for uid 65534 host-wide via docker --ulimit nproc`,
  memoryBytes: "cgroup memory.max via docker --memory, with --memory-swap equal so no swap is added"
});

const SECCOMP_ARCHITECTURES: Readonly<Record<string, string>> = Object.freeze({ x64: "SCMP_ARCH_X86_64", arm64: "SCMP_ARCH_AARCH64" });

/**
 * The calls the seccomp profile allows without conditions. Names a kernel architecture lacks (for example `open` on
 * arm64) are skipped by the runtime.
 */
export const ORCHESTRATION_SECCOMP_ALLOWED: readonly string[] = Object.freeze([
  // Files and descriptors. The root filesystem is read-only; no call here creates, renames or removes a path.
  "read", "write", "readv", "writev", "pread64", "pwrite64", "preadv", "preadv2", "pwritev", "pwritev2",
  "open", "openat", "openat2", "close", "close_range", "stat", "fstat", "lstat", "newfstatat", "statx", "statfs", "fstatfs",
  "lseek", "access", "faccessat", "faccessat2", "readlink", "readlinkat", "getcwd", "chdir", "fchdir", "getdents", "getdents64",
  "fcntl", "dup", "dup2", "dup3", "pipe", "pipe2", "ioctl", "flock", "fsync", "fdatasync", "fadvise64",
  // Memory.
  "brk", "mmap", "munmap", "mprotect", "mremap", "madvise", "mincore", "msync", "membarrier", "pkey_alloc", "pkey_free", "pkey_mprotect",
  // The exec chain env -> prlimit -> node.
  "execve",
  // Threads and scheduling.
  "futex", "futex_waitv", "futex_wait", "futex_wake", "futex_requeue", "set_robust_list", "get_robust_list", "set_tid_address", "rseq",
  "gettid", "tgkill", "tkill", "sched_yield", "sched_getaffinity", "sched_getparam", "sched_getscheduler", "sched_get_priority_max",
  "sched_get_priority_min", "sched_getattr", "getpriority",
  // Signals.
  "rt_sigaction", "rt_sigprocmask", "rt_sigreturn", "rt_sigsuspend", "rt_sigtimedwait", "rt_sigpending", "sigaltstack", "kill",
  "restart_syscall", "pause", "alarm", "signalfd", "signalfd4",
  // Event loop.
  "epoll_create", "epoll_create1", "epoll_ctl", "epoll_wait", "epoll_pwait", "epoll_pwait2", "eventfd", "eventfd2", "poll", "ppoll",
  "select", "pselect6", "timerfd_create", "timerfd_settime", "timerfd_gettime",
  // Time.
  "clock_gettime", "clock_getres", "clock_nanosleep", "nanosleep", "gettimeofday", "time", "times", "getitimer", "setitimer",
  "timer_create", "timer_settime", "timer_gettime", "timer_delete", "timer_getoverrun",
  // Identity and limits (read, or lowered: no capability is held to raise a hard limit).
  "getpid", "getppid", "getuid", "geteuid", "getgid", "getegid", "getgroups", "getresuid", "getresgid", "getpgrp", "getpgid", "getsid",
  "uname", "sysinfo", "getrlimit", "setrlimit", "prlimit64", "getrusage", "getcpu", "getrandom", "prctl", "arch_prctl", "umask",
  "exit", "exit_group"
]);

/** Calls the profile leaves out on purpose; a unit test checks that none of them is allowed. */
export const ORCHESTRATION_SECCOMP_DENIED: readonly string[] = Object.freeze([
  "fork", "vfork", "clone3", "execveat",
  "socket", "socketpair", "socketcall", "connect", "accept", "accept4", "bind", "listen", "sendto", "recvfrom", "sendmsg", "recvmsg",
  "sendmmsg", "recvmmsg", "getsockopt", "setsockopt", "getsockname", "getpeername", "shutdown",
  "unshare", "setns", "mount", "umount2", "pivot_root", "chroot", "mount_setattr", "move_mount", "open_tree", "fsopen", "fsconfig",
  "fsmount", "fspick", "ptrace", "process_vm_readv", "process_vm_writev", "kcmp", "pidfd_open", "pidfd_getfd", "pidfd_send_signal",
  "bpf", "perf_event_open", "keyctl", "add_key", "request_key", "userfaultfd", "io_uring_setup", "io_uring_enter", "io_uring_register",
  "memfd_create", "memfd_secret", "msgget", "msgsnd", "msgrcv", "msgctl",
  "init_module", "finit_module", "delete_module", "kexec_load", "kexec_file_load", "reboot", "swapon",
  "swapoff", "syslog", "acct", "personality", "modify_ldt", "name_to_handle_at", "open_by_handle_at", "setuid", "setgid", "setreuid",
  "setregid", "setresuid", "setresgid", "setfsuid", "setfsgid", "setgroups", "capset", "setpriority",
  "sched_setaffinity", "sched_setscheduler", "sched_setparam", "sched_setattr",
  "mkdir", "mkdirat", "rename", "renameat", "renameat2", "unlink", "unlinkat", "rmdir", "link", "linkat", "symlink", "symlinkat",
  "chmod", "fchmod", "fchmodat", "chown", "fchown", "fchownat", "lchown", "truncate", "ftruncate", "mknod", "mknodat",
  "setxattr", "lsetxattr", "fsetxattr", "inotify_init1", "fanotify_init", "wait4", "waitid"
]);

const CLONE_THREAD = 0x0001_0000;
/** CLONE_NEWNS, CLONE_NEWCGROUP, CLONE_NEWUTS, CLONE_NEWIPC, CLONE_NEWUSER, CLONE_NEWPID and CLONE_NEWNET. */
const CLONE_NAMESPACE_FLAGS = 0x7e02_0000;
const EPERM = 1;
const ENOSYS = 38;

/** One rule of a Docker seccomp profile. */
export interface OrchestrationSeccompRule {
  readonly names: readonly string[];
  readonly action: "SCMP_ACT_ALLOW" | "SCMP_ACT_ERRNO";
  readonly errnoRet?: number;
  readonly args?: readonly { readonly index: number; readonly value: number; readonly valueTwo: number; readonly op: "SCMP_CMP_MASKED_EQ" }[];
}

/** A Docker seccomp profile. */
export interface OrchestrationSeccompProfile {
  readonly defaultAction: "SCMP_ACT_ERRNO";
  readonly defaultErrnoRet: number;
  readonly architectures: readonly string[];
  readonly syscalls: readonly OrchestrationSeccompRule[];
}

/**
 * The seccomp profile for an architecture (`process.arch` naming). It lists the native architecture only, so a call
 * made through a compat ABI (such as 32-bit `int 0x80` on x86_64) is denied. Returns undefined for an architecture
 * the launcher does not support.
 */
export function orchestrationSeccompProfile(arch: string = process.arch): OrchestrationSeccompProfile | undefined {
  const architecture = SECCOMP_ARCHITECTURES[arch];
  if (architecture === undefined) return undefined;
  return {
    defaultAction: "SCMP_ACT_ERRNO",
    defaultErrnoRet: EPERM,
    architectures: [architecture],
    syscalls: [
      { names: ORCHESTRATION_SECCOMP_ALLOWED, action: "SCMP_ACT_ALLOW" },
      // A thread: CLONE_THREAD set and every namespace flag clear. Anything else falls to the default (EPERM).
      {
        names: ["clone"],
        action: "SCMP_ACT_ALLOW",
        args: [{ index: 0, value: CLONE_THREAD | CLONE_NAMESPACE_FLAGS, valueTwo: CLONE_THREAD, op: "SCMP_CMP_MASKED_EQ" }]
      },
      // seccomp cannot read clone3's flags (they sit behind a pointer); ENOSYS makes glibc fall back to clone.
      { names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: ENOSYS }
    ]
  };
}

/**
 * The Docker-compatible CLI in the system directories; its resolved file must be owned by root or the current user and not
 * be group- or world-writable. With `auto`, Podman is used only where no Docker CLI is installed: a refused one selects nothing.
 */
export function findDockerCli(): string | undefined {
  return findContainerCli(containerRuntimePreference());
}

export function findContainerCli(preference: "docker" | "podman" | "auto"): string | undefined {
  const names = preference === "auto" ? ["docker", "podman"] : [preference];
  for (const name of names) {
    let refused = false;
    for (const dir of ORCHESTRATION_DOCKER_SEARCH_DIRS) {
      const candidate = path.join(dir, name);
      try {
        const stat = statSync(candidate);
        if (!stat.isFile()) continue;
        if ((stat.mode & 0o022) !== 0 || (stat.uid !== 0 && stat.uid !== process.getuid?.())) {
          refused = true;
          continue;
        }
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
    if (refused) return undefined;
  }
  return undefined;
}

function runtimeOfCli(cli: string): ContainerRuntime {
  return path.basename(cli).toLowerCase() === "podman" ? "podman" : "docker";
}

/** The env of the docker-compatible CLI process: a constant PATH plus the client variables set in `env`. */
export function dockerOrchestrationClientEnv(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const out: Record<string, string> = { PATH: ORCHESTRATION_DOCKER_CLIENT_PATH };
  for (const key of ORCHESTRATION_DOCKER_CLIENT_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== "") out[key] = value;
  }
  return out;
}

const positiveInteger = (name: string, value: number): number => {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`the docker launcher needs ${name} as a positive integer, got ${String(value)}`);
  return value;
};

/**
 * The `docker` argv for one launch (without the docker path). `seccompPath` is the profile file and `name` the
 * container name. `deadlineMs` is the monotonic expiry time for the sweep; it defaults to the current monotonic
 * time plus the run wall-clock allowance plus {@link ORCHESTRATION_DOCKER_DEADLINE_MARGIN_MS}. When available,
 * the clock identity is also labelled. The script bytes are not part of the argv: the container reads them from stdin.
 * @throws RangeError when a limit or the deadline is not a positive integer.
 */
export function dockerOrchestrationArgs(
  spec: OrchestrationLaunchSpec,
  seccompPath: string,
  name: string,
  deadlineMs: number = orchestrationDockerMonotonicMs() + ORCHESTRATION_CHILD_WALL_CLOCK_MS + ORCHESTRATION_DOCKER_DEADLINE_MARGIN_MS
): string[] {
  const { cpuSeconds, addressSpaceBytes, openFiles, processes, memoryBytes } = spec.limits;
  const cpu = positiveInteger("cpuSeconds", cpuSeconds);
  const files = positiveInteger("openFiles", openFiles);
  const memory = positiveInteger("memoryBytes", memoryBytes);
  const deadline = positiveInteger("deadlineMs", deadlineMs);
  const clockId = orchestrationDockerClockId();
  return [
    "run",
    "--rm",
    "-i",
    "--name", name,
    "--label", `${ORCHESTRATION_DOCKER_LABEL}=1`,
    "--label", `${ORCHESTRATION_DOCKER_DEADLINE_LABEL}=${deadline}`,
    ...(clockId === undefined ? [] : ["--label", `${ORCHESTRATION_DOCKER_CLOCK_LABEL}=${clockId}`]),
    "--hostname", ORCHESTRATION_DOCKER_HOSTNAME,
    "--dns", "127.0.0.1",
    "--dns-search", ".",
    "--pull", "never",
    "--network", "none",
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--security-opt", `seccomp=${seccompPath}`,
    "--pids-limit", String(positiveInteger("processes", processes)),
    "--memory", String(memory),
    "--memory-swap", String(memory),
    "--cpus", "1",
    "--ulimit", `nofile=${files}:${files}`,
    "--ulimit", `nproc=${ORCHESTRATION_DOCKER_NPROC}:${ORCHESTRATION_DOCKER_NPROC}`,
    "--ulimit", `cpu=${cpu}:${cpu}`,
    "--ulimit", "core=0:0",
    "--ulimit", "msgqueue=0:0",
    // Podman too: the container mounts nothing, so the script never needs the host user's uid, and
    // keep-id would run it as that user (as root under rootful Podman) instead of nobody.
    "--user", ORCHESTRATION_DOCKER_USER,
    "--ipc", "none",
    "--log-driver", "none",
    "--workdir", "/",
    "--entrypoint", ORCHESTRATION_DOCKER_ENV_PATH,
    ORCHESTRATION_DOCKER_IMAGE,
    "-i",
    ORCHESTRATION_DOCKER_PRLIMIT_PATH,
    `--as=${positiveInteger("addressSpaceBytes", addressSpaceBytes)}`,
    "--",
    ORCHESTRATION_DOCKER_NODE_PATH,
    ...spec.nodeArgs,
    "-e",
    spec.bootstrapSource
  ];
}

/**
 * The docker launcher for a docker CLI path. Each command writes the seccomp profile to a fresh 0700 temp dir as a
 * 0600 file and names its container; `cleanup` force-removes that container (a SIGKILL of the docker CLI does not
 * stop it) and deletes the profile.
 * @throws Error from `command` when this architecture has no seccomp profile.
 */
export function dockerOrchestrationLauncher(dockerPath: string, runtime: ContainerRuntime = runtimeOfCli(dockerPath)): OrchestrationLauncher {
  return {
    kind: runtime,
    enforcement: ORCHESTRATION_DOCKER_ENFORCEMENT,
    command(spec: OrchestrationLaunchSpec): OrchestrationLaunchCommand {
      const profile = orchestrationSeccompProfile();
      if (profile === undefined) throw new Error(`the docker launcher has no seccomp profile for architecture ${process.arch}`);
      const env = dockerOrchestrationClientEnv();
      const name = `${ORCHESTRATION_DOCKER_NAME_PREFIX}${randomBytes(12).toString("hex")}`;
      const dir = mkdtempSync(path.join(tmpdir(), "omega-orchestration-seccomp-"));
      const seccompPath = path.join(dir, "seccomp.json");
      let args: string[];
      try {
        writeFileSync(seccompPath, JSON.stringify(profile), { mode: 0o600, flag: "wx" });
        args = dockerOrchestrationArgs(spec, seccompPath, name);
      } catch (error) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Report the setup failure even if the profile directory could not be removed.
        }
        throw error;
      }
      let cleaned = false;
      return {
        file: dockerPath,
        args,
        env,
        cleanup() {
          if (cleaned) return;
          cleaned = true;
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch {
            // A profile cleanup error must not prevent container removal.
          }
          try {
            const remover = spawn(dockerPath, ["rm", "--force", name], { env, cwd: "/", stdio: "ignore", windowsHide: true });
            remover.on("error", () => undefined);
            remover.unref();
          } catch {
            // The container ends with its stdin and its CPU limit when it cannot be removed here.
          }
        }
      };
    }
  };
}

interface CapturedRun {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
  readonly timedOut: boolean;
}

const CAPTURE_CHARS = 64 * 1024;

function capture(
  file: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  stdin: string,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<CapturedRun> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError: string | undefined;
    let settled = false;
    const child = spawn(file, args, { env, cwd: "/", stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stop = (): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref?.();
    const onAbort = (): void => stop();
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, signal: exitSignal, stdout, stderr, timedOut, ...(spawnError !== undefined ? { error: spawnError } : {}) });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < CAPTURE_CHARS) stdout += chunk.slice(0, CAPTURE_CHARS - stdout.length);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < CAPTURE_CHARS) stderr += chunk.slice(0, CAPTURE_CHARS - stderr.length);
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.on("close", (code, exitSignal) => finish(code, exitSignal));
    if (signal?.aborted === true) stop();
    child.stdin.end(stdin);
  });
}

const CONTAINER_ID = /^[0-9a-f]{12,64}$/u;
const DEADLINE = /^[0-9]{1,15}$/u;

/**
 * The container ids in `docker ps --format '{{.ID}} {{.Label "omega.orchestration.deadline"}}'` output whose
 * deadline is at or before the supplied monotonic time or is not a plain decimal number. Lines whose id is not
 * lowercase hex are skipped, so nothing but an id reaches `docker rm`.
 */
export function expiredOrchestrationContainers(psOutput: string, nowMs: number): string[] {
  const expired: string[] = [];
  for (const line of psOutput.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const space = trimmed.indexOf(" ");
    const id = space < 0 ? trimmed : trimmed.slice(0, space);
    const deadline = space < 0 ? "" : trimmed.slice(space + 1).trim();
    if (!regExpTest(CONTAINER_ID, id)) continue;
    if (!regExpTest(DEADLINE, deadline) || Number(deadline) <= nowMs) expired.push(id);
  }
  return expired;
}

/** How long the sweep waits for `docker ps`, and for `docker rm`, before it gives up on that step. */
export const ORCHESTRATION_DOCKER_SWEEP_TIMEOUT_MS = 5_000;

/**
 * Force-removes Omega-prefixed orchestration containers whose same-clock deadline has passed or is malformed.
 * Best effort: a failed, slow or aborted `docker ps` or `docker rm` ends the sweep without an error, and each
 * step is bounded by {@link ORCHESTRATION_DOCKER_SWEEP_TIMEOUT_MS}. Returns the ids it asked docker to remove.
 */
async function sweepExpiredOrchestrationContainers(
  docker: string,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal | undefined
): Promise<readonly string[]> {
  const clockId = orchestrationDockerClockId();
  if (clockId === undefined) return [];
  try {
    const ps = await capture(
      docker,
      [
        "ps", "-a", "--no-trunc",
        "--filter", `name=^/${ORCHESTRATION_DOCKER_NAME_PREFIX}`,
        "--filter", `label=${ORCHESTRATION_DOCKER_LABEL}=1`,
        "--filter", `label=${ORCHESTRATION_DOCKER_CLOCK_LABEL}=${clockId}`,
        "--format", `{{.ID}} {{.Label "${ORCHESTRATION_DOCKER_DEADLINE_LABEL}"}}`
      ],
      env,
      "",
      ORCHESTRATION_DOCKER_SWEEP_TIMEOUT_MS,
      signal
    );
    if (ps.code !== 0 || ps.timedOut) return [];
    // Output cut at the capture cap can end in a partial line whose deadline reads as an earlier time; drop it.
    const listed = ps.stdout.length >= CAPTURE_CHARS ? ps.stdout.slice(0, ps.stdout.lastIndexOf("\n") + 1) : ps.stdout;
    const expired = expiredOrchestrationContainers(listed, orchestrationDockerMonotonicMs());
    if (expired.length === 0) return [];
    await capture(docker, ["rm", "--force", "--", ...expired], env, "", ORCHESTRATION_DOCKER_SWEEP_TIMEOUT_MS, signal);
    return expired;
  } catch {
    return [];
  }
}

/** The stdin line the probe container echoes back. */
export const ORCHESTRATION_DOCKER_PROBE_INPUT = "omega-docker-probe";

/**
 * The probe program. It runs without node's permission model, so what it reports is the container's confinement
 * alone: its stdin, its env size, its uid and gid, and the outcome of a spawn, a write to /tmp and a TCP connect.
 */
export const ORCHESTRATION_DOCKER_PROBE_SOURCE = [
  "const out = { env: Object.keys(process.env).length, uid: process.getuid(), gid: process.getgid() };",
  "let input = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => { input += chunk; });",
  "process.stdin.on('end', () => {",
  "  out.input = input.trim();",
  "  try { const r = require('child_process').spawnSync('/usr/local/bin/node', ['-e', '0']); out.spawn = r.error ? String(r.error.code) : 'ran'; } catch (e) { out.spawn = String(e.code); }",
  "  try { require('fs').writeFileSync('/tmp/omega-probe', 'x'); out.tmp = 'written'; } catch (e) { out.tmp = String(e.code); }",
  "  const socket = require('net').connect(9, '127.0.0.1');",
  "  const report = (tcp) => { out.tcp = tcp; process.stdout.write(JSON.stringify(out) + '\\n'); };",
  "  socket.on('error', (e) => report(String(e.code)));",
  "  socket.on('connect', () => { socket.destroy(); report('connected'); });",
  "});"
].join("\n");

/** The node flags of the probe run: those of the child minus `--permission`, so the OS layer is tested alone. */
export const ORCHESTRATION_DOCKER_PROBE_NODE_ARGS: readonly string[] = Object.freeze(["--jitless", "--max-old-space-size=96"]);

/** Why a probe report does not show a confined container, or undefined when it does. */
export function dockerProbeReportProblem(stdout: string): string | undefined {
  const line = stdout.trim().split("\n").pop() ?? "";
  let report: unknown;
  try {
    report = JSON.parse(line) as unknown;
  } catch {
    return "the probe container wrote no report";
  }
  if (report === null || typeof report !== "object") return "the probe container wrote no report";
  const r = report as Record<string, unknown>;
  if (r.input !== ORCHESTRATION_DOCKER_PROBE_INPUT) return "the probe container did not read its stdin";
  if (r.env !== 0) return `the probe container has ${String(r.env)} env variables, expected 0`;
  if (r.uid !== 65534 || r.gid !== 65534) return `the probe container runs as ${String(r.uid)}:${String(r.gid)}, expected 65534:65534`;
  if (typeof r.spawn !== "string" || r.spawn === "ran") return "the probe container could start a process (is seccomp enforced by this Docker daemon?)";
  if (typeof r.tmp !== "string" || r.tmp === "written") return "the probe container could write /tmp";
  if (typeof r.tcp !== "string" || r.tcp === "connected") return "the probe container could open a TCP connection";
  return undefined;
}

/** The outcome of the docker probe. */
export type DockerOrchestrationProbe =
  | { readonly ok: true; readonly launcher: OrchestrationLauncher }
  | { readonly ok: false; readonly message: string };

const firstLine = (text: string): string => text.split("\n").map((line) => line.trim()).find((line) => line.length > 0)?.slice(0, 300) ?? "";

/**
 * Checks that the docker launcher works here: the docker CLI is in a fixed system directory, the pinned image is
 * present locally (it is not pulled), and a confined run of the probe program reports an empty env, uid 65534 and a
 * denied spawn, /tmp write and TCP connect. Any failure returns ok:false with what to install or run.
 *
 * Podman is refused, before it is started, when a command sandboxed in `workspaceRoot` could change the settings it reads.
 *
 * Once the docker CLI is found, the probe first sweeps expired orchestration containers with the Omega name
 * prefix and a comparable monotonic deadline, such as one left by a parent that was killed hard. The sweep is
 * bounded in time and its failure does not fail the probe.
 */
export async function probeDockerOrchestrationLauncher(
  options: { readonly signal?: AbortSignal; readonly workspaceRoot?: string } = {}
): Promise<DockerOrchestrationProbe> {
  if (orchestrationSeccompProfile() === undefined) return { ok: false, message: `the docker launcher supports x64 and arm64, not ${process.arch}` };
  const docker = findDockerCli();
  if (docker === undefined) {
    return { ok: false, message: `no usable Docker or Podman CLI in ${ORCHESTRATION_DOCKER_SEARCH_DIRS.join(", ")} (it must belong to root or to you, and be writable only by its owner); install Docker, Podman or bubblewrap to run orchestration scripts` };
  }
  let runtime: ContainerRuntime;
  try {
    runtime = usableContainerRuntime(docker, options.workspaceRoot !== undefined ? { root: options.workspaceRoot } : {});
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const env = dockerOrchestrationClientEnv();
  await sweepExpiredOrchestrationContainers(docker, env, options.signal);
  const inspect = await capture(docker, ["image", "inspect", "--format", "{{.Id}}", ORCHESTRATION_DOCKER_IMAGE], env, "", 30_000, options.signal);
  if (inspect.code !== 0) {
    const detail = firstLine(inspect.stderr) || inspect.error || (inspect.timedOut ? "timed out" : "failed");
    return { ok: false, message: `the image ${ORCHESTRATION_DOCKER_IMAGE} is not available (${detail}); run: docker pull ${ORCHESTRATION_DOCKER_IMAGE}` };
  }
  const launcher = dockerOrchestrationLauncher(docker, runtime);
  let command: OrchestrationLaunchCommand;
  try {
    command = launcher.command({ nodeArgs: ORCHESTRATION_DOCKER_PROBE_NODE_ARGS, bootstrapSource: ORCHESTRATION_DOCKER_PROBE_SOURCE, limits: ORCHESTRATION_CHILD_OS_LIMITS });
  } catch (error) {
    return { ok: false, message: `the docker launcher could not prepare its seccomp profile: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const run = await capture(command.file, command.args, command.env, `${ORCHESTRATION_DOCKER_PROBE_INPUT}\n`, 60_000, options.signal);
    if (run.code !== 0) {
      const detail = firstLine(run.stderr.split("\n").filter((line) => !line.includes("disabling flag --expose_wasm")).join("\n"))
        || run.error || (run.timedOut ? "timed out" : `exit ${String(run.code ?? run.signal)}`);
      return { ok: false, message: `the confined docker probe failed (${detail})` };
    }
    const problem = dockerProbeReportProblem(run.stdout);
    if (problem !== undefined) return { ok: false, message: `the confined docker probe failed: ${problem}` };
    return { ok: true, launcher };
  } finally {
    command.cleanup?.();
  }
}
