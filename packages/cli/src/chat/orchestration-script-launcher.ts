/**
 * OS launchers for the orchestration child. A launcher turns the node flags, the bootstrap constant and the OS limits
 * into one command; the script bytes are not part of it and travel over stdin only.
 *
 * Selection is per platform and has no override: on Linux the bubblewrap launcher is used when its probe passes,
 * else the Docker launcher when its probe passes, else the open is refused with a message naming what to install.
 * darwin is refused (fi-sec option b), as are Windows and every other platform. No path in this module runs the
 * child without a launcher.
 *
 * The bubblewrap launcher runs `bwrap` with every namespace unshared (an empty network namespace included), a tmpfs
 * root that holds only read-only binds of the node binary, prlimit and the shared libraries they load, a fresh
 * /proc and a read-only /dev, then `prlimit` inside the sandbox, then node. prlimit runs inside the new user
 * namespace on purpose: RLIMIT_NPROC is checked against the task count of every user namespace up the chain, each
 * level against the limit its creator had, so a small RLIMIT_NPROC set before `bwrap` makes bwrap's own clone fail
 * whenever the user runs more tasks than the limit outside. Set inside, the limit counts only the sandbox's tasks.
 *
 * RLIMIT_NPROC alone does not stop a fork: node needs most of its task budget for its own threads, and the slot a
 * transient thread (the vm timeout watchdog) uses is free between runs. So bwrap also installs a seccomp filter
 * (`--seccomp 3`) built by orchestrationBwrapSeccompProgram. It denies by default and allows the calls the Docker
 * launcher's profile allows (ORCHESTRATION_BWRAP_SECCOMP_ALLOW), clone only with CLONE_THREAD and no namespace flag,
 * and socket metadata only for stdio; clone3 fails with ENOSYS, so glibc falls back to clone. So fork, vfork, sockets,
 * namespace and mount calls, ptrace, bpf, keyrings, userfaultfd, perf events, io_uring, execveat, memfd, SysV shared
 * memory, SysV and POSIX message queues, calls that change credentials, scheduling or the filesystem, and every call
 * neither backend lists fail. A call through another ABI kills the process. bwrap gives the child no memory cgroup,
 * so the filter also denies calls whose memory is outside RLIMIT_AS. Denied native calls return EPERM (or ENOSYS for
 * clone3), so Node can tolerate a denied scheduler operation.
 *
 * The program travels to bwrap on fd 3 (OrchestrationLaunchCommand.extraInput). bwrap 0.9 reads a `--seccomp` fd to
 * EOF (load_file_data), closes it and checks the length is a multiple of 8 (seccomp_program_new); it does this in the
 * sandbox process, which then execs prlimit directly (`--as-pid-1`, so no further fork), and the monitor process
 * closes every fd above 2 after its clone. Neither prlimit nor node inherits fd 3. bwrap sets PR_SET_NO_NEW_PRIVS
 * and applies the filter just before that exec, so the filter covers prlimit and node, and not bwrap's own setup.
 */
// Lazy-loaded inside probeBwrapOrchestrationLauncher so CLI startup stays off the studio subgraph.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { ORCHESTRATION_DOCKER_IMAGE, probeDockerOrchestrationLauncher } from "./orchestration-script-launcher-docker.js";
import { ORCHESTRATION_CHILD_OS_LIMITS } from "./orchestration-script-limits.js";
import { regExpTest } from "../own-fields.js";

/** The OS limits a launcher applies to the child. */
export interface OrchestrationOsLimits {
  /** RLIMIT_CPU, in seconds. */
  readonly cpuSeconds: number;
  /** RLIMIT_AS, in bytes. */
  readonly addressSpaceBytes: number;
  /** RLIMIT_NOFILE. */
  readonly openFiles: number;
  /** RLIMIT_NPROC in a fresh user namespace (bwrap), or the container's pids limit (docker). */
  readonly processes: number;
  /** The container memory limit (docker), or the RSS watchdog cap (darwin). */
  readonly memoryBytes: number;
}

/** What a launcher starts: node flags, the bootstrap constant passed after `-e`, and the limits. */
export interface OrchestrationLaunchSpec {
  /** Node flags only; no `-e`. */
  readonly nodeArgs: readonly string[];
  /** The constant passed after `-e`. */
  readonly bootstrapSource: string;
  readonly limits: OrchestrationOsLimits;
}

/** One launch: the launcher executable, its argv and its env. The script bytes are not in it. */
export interface OrchestrationLaunchCommand {
  /** Absolute path of the launcher executable. */
  readonly file: string;
  readonly args: readonly string[];
  /** The env of the launcher process itself. */
  readonly env: Readonly<Record<string, string>>;
  /** Removes the launch's temp files, if any. */
  readonly cleanup?: () => void;
  /**
   * Bytes for the launcher to read on one extra fd: spawnOrchestrationLaunch opens a pipe at `fd`, writes `bytes`
   * and ends it. The bwrap launcher passes its seccomp program this way.
   */
  readonly extraInput?: { readonly fd: typeof ORCHESTRATION_BWRAP_SECCOMP_FD; readonly bytes: Uint8Array };
}

export type OrchestrationLauncherKind = "bwrap" | "docker" | "podman" | "sandbox-exec";

/** An OS launcher for the orchestration child. */
export interface OrchestrationLauncher {
  readonly kind: OrchestrationLauncherKind;
  /** How this launcher enforces each limit, for the record. */
  readonly enforcement: Readonly<Record<keyof OrchestrationOsLimits, string>>;
  command(spec: OrchestrationLaunchSpec): OrchestrationLaunchCommand;
}

/** The launcher chosen for this platform, or why none can run; `tried` lists each launcher probed and its outcome. */
export type OrchestrationLauncherChoice =
  | { readonly ok: true; readonly launcher: OrchestrationLauncher; readonly tried: readonly string[] }
  | { readonly ok: false; readonly message: string; readonly tried: readonly string[] };

/** The only directories searched for launcher executables; PATH is not consulted. */
export const ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS: readonly string[] = Object.freeze(["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"]);

/** The refusal on darwin (fi-sec option b). */
export const ORCHESTRATION_DARWIN_UNAVAILABLE_MESSAGE = "orchestration scripts need a runtime-proven macOS sandbox; not available in this build";

/** Where the node binary is bound inside the bubblewrap sandbox. */
export const ORCHESTRATION_BWRAP_NODE_PATH = "/omega/node";

/** Where the environment-clearing helper is bound inside the bubblewrap sandbox. */
const BWRAP_ENV_PATH = "/omega/env";

/**
 * The bwrap flags before the binds. `--unshare-all` gives an empty network namespace; `--as-pid-1` keeps bwrap's
 * reaper out of the sandbox, so every task counted against RLIMIT_NPROC is node's.
 */
export const ORCHESTRATION_BWRAP_FLAGS: readonly string[] = Object.freeze([
  "--unshare-all",
  "--unshare-user",
  "--disable-userns",
  "--die-with-parent",
  "--new-session",
  "--as-pid-1",
  "--clearenv",
  "--cap-drop",
  "ALL"
]);

/** The bwrap mounts after the binds: a fresh /proc, a read-only /dev, a read-only root, and `/` as the cwd. */
export const ORCHESTRATION_BWRAP_MOUNTS: readonly string[] = Object.freeze([
  "--proc",
  "/proc",
  "--dev",
  "/dev",
  "--remount-ro",
  "/dev",
  "--remount-ro",
  "/",
  "--chdir",
  "/"
]);

/** The fd on which bwrap reads the seccomp program (`--seccomp 3`). */
export const ORCHESTRATION_BWRAP_SECCOMP_FD = 3;

/** AUDIT_ARCH values of the architectures the seccomp program supports, by `process.arch` name. */
export const ORCHESTRATION_SECCOMP_AUDIT_ARCH: Readonly<Record<"x64" | "arm64", number>> = Object.freeze({ x64: 0xc000_003e, arm64: 0xc000_00b7 });

/**
 * Calls the bwrap seccomp program fails with EPERM, named with their numbers on x86_64 and aarch64 (`undefined` where
 * the architecture has no such call). The program denies by default, so these fail as every call outside
 * ORCHESTRATION_BWRAP_SECCOMP_ALLOW does; the list names the ones the tests check. clone and clone3 have their own rules.
 */
export const ORCHESTRATION_BWRAP_SECCOMP_EPERM: readonly (readonly [name: string, x64: number | undefined, arm64: number | undefined])[] = Object.freeze([
  // Process creation (clone is handled by its own rule).
  ["fork", 57, undefined],
  ["vfork", 58, undefined],
  // Sockets. The network namespace is empty; a socket call has nothing to reach.
  ["socket", 41, 198],
  ["socketpair", 53, 199],
  ["connect", 42, 203],
  ["accept", 43, 202],
  ["accept4", 288, 242],
  ["bind", 49, 200],
  ["listen", 50, 201],
  ["sendto", 44, 206],
  ["recvfrom", 45, 207],
  ["sendmsg", 46, 211],
  ["recvmsg", 47, 212],
  ["sendmmsg", 307, 269],
  ["recvmmsg", 299, 243],
  ["setsockopt", 54, 208],
  ["getpeername", 52, 205],
  ["shutdown", 48, 210],
  // Namespaces and mounts.
  ["unshare", 272, 97],
  ["setns", 308, 268],
  ["mount", 165, 40],
  ["umount2", 166, 39],
  ["pivot_root", 155, 41],
  ["chroot", 161, 51],
  ["open_tree", 428, 428],
  ["move_mount", 429, 429],
  ["fsopen", 430, 430],
  ["fsconfig", 431, 431],
  ["fsmount", 432, 432],
  ["fspick", 433, 433],
  ["mount_setattr", 442, 442],
  ["open_tree_attr", 467, 467],
  // Other processes' memory and descriptors.
  ["ptrace", 101, 117],
  ["process_vm_readv", 310, 270],
  ["process_vm_writev", 311, 271],
  ["kcmp", 312, 272],
  ["pidfd_getfd", 438, 438],
  ["pidfd_open", 434, 434],
  ["pidfd_send_signal", 424, 424],
  ["wait4", 61, 260],
  ["waitid", 247, 95],
  // Kernel attack surface node does not use.
  ["bpf", 321, 280],
  ["perf_event_open", 298, 241],
  ["keyctl", 250, 219],
  ["add_key", 248, 217],
  ["request_key", 249, 218],
  ["userfaultfd", 323, 282],
  ["io_uring_setup", 425, 425],
  ["io_uring_enter", 426, 426],
  ["io_uring_register", 427, 427],
  ["execveat", 322, 281],
  ["modify_ldt", 154, undefined],
  ["personality", 135, 92],
  // Credential, capability and scheduler changes.
  ["setuid", 105, 146],
  ["setgid", 106, 144],
  ["setreuid", 113, 145],
  ["setregid", 114, 143],
  ["setresuid", 117, 147],
  ["setresgid", 119, 149],
  ["setfsuid", 122, 151],
  ["setfsgid", 123, 152],
  ["setgroups", 116, 159],
  ["capset", 126, 91],
  ["setpriority", 141, 140],
  ["sched_setattr", 314, 274],
  ["sched_setparam", 142, 118],
  ["sched_setscheduler", 144, 119],
  ["sched_setaffinity", 203, 122],
  // Filesystem changes and watches, as in the Docker deny inventory.
  ["mkdir", 83, undefined],
  ["mkdirat", 258, 34],
  ["rename", 82, undefined],
  ["renameat", 264, 38],
  ["renameat2", 316, 276],
  ["unlink", 87, undefined],
  ["unlinkat", 263, 35],
  ["rmdir", 84, undefined],
  ["link", 86, undefined],
  ["linkat", 265, 37],
  ["symlink", 88, undefined],
  ["symlinkat", 266, 36],
  ["chmod", 90, undefined],
  ["fchmod", 91, 52],
  ["fchmodat", 268, 53],
  ["chown", 92, undefined],
  ["fchown", 93, 55],
  ["fchownat", 260, 54],
  ["lchown", 94, undefined],
  ["truncate", 76, 45],
  ["ftruncate", 77, 46],
  ["mknod", 133, undefined],
  ["mknodat", 259, 33],
  ["setxattr", 188, 5],
  ["lsetxattr", 189, 6],
  ["fsetxattr", 190, 7],
  ["inotify_init1", 294, 26],
  ["fanotify_init", 300, 262],
  // Memfd pages and POSIX message queues can consume memory outside RLIMIT_AS; bwrap has no memory cgroup.
  ["memfd_create", 319, 279],
  ["memfd_secret", 447, 447],
  // SysV IPC can also allocate kernel resources outside RLIMIT_AS.
  ["shmget", 29, 194],
  ["shmat", 30, 196],
  ["shmctl", 31, 195],
  ["shmdt", 67, 197],
  ["semget", 64, 190],
  ["semop", 65, 193],
  ["semctl", 66, 191],
  ["semtimedop", 220, 192],
  ["msgget", 68, 186],
  ["msgsnd", 69, 189],
  ["msgrcv", 70, 188],
  ["msgctl", 71, 187],
  ["mq_open", 240, 180],
  ["mq_unlink", 241, 181],
  ["mq_timedsend", 242, 182],
  ["mq_timedreceive", 243, 183],
  ["mq_notify", 244, 184],
  ["mq_getsetattr", 245, 185],
  // Calls that need a capability bwrap has dropped; denied here as well.
  ["init_module", 175, 105],
  ["finit_module", 313, 273],
  ["delete_module", 176, 106],
  ["kexec_load", 246, 104],
  ["kexec_file_load", 320, 294],
  ["reboot", 169, 142],
  ["swapon", 167, 224],
  ["swapoff", 168, 225],
  ["acct", 163, 89],
  ["syslog", 103, 116],
  ["name_to_handle_at", 303, 264],
  ["open_by_handle_at", 304, 265]
] as const);

/**
 * The calls the bwrap seccomp program allows, with their numbers on x86_64 and aarch64 (`undefined` where the architecture
 * has no such call), taken from the kernel headers (asm/unistd_64.h and asm-generic/unistd.h). The names are the Docker
 * launcher's ORCHESTRATION_SECCOMP_ALLOWED, so both backends allow the same calls; every other call fails with EPERM
 * (clone, clone3 and the stdio socket queries have their own rules).
 */
export const ORCHESTRATION_BWRAP_SECCOMP_ALLOW: readonly (readonly [name: string, x64: number | undefined, arm64: number | undefined])[] = Object.freeze([
  ["read", 0, 63], ["write", 1, 64], ["readv", 19, 65], ["writev", 20, 66], ["pread64", 17, 67], ["pwrite64", 18, 68],
  ["preadv", 295, 69], ["preadv2", 327, 286], ["pwritev", 296, 70], ["pwritev2", 328, 287], ["open", 2, undefined],
  ["openat", 257, 56], ["openat2", 437, 437], ["close", 3, 57], ["close_range", 436, 436], ["stat", 4, undefined],
  ["fstat", 5, 80], ["lstat", 6, undefined], ["newfstatat", 262, 79], ["statx", 332, 291], ["statfs", 137, 43],
  ["fstatfs", 138, 44], ["lseek", 8, 62], ["access", 21, undefined], ["faccessat", 269, 48], ["faccessat2", 439, 439],
  ["readlink", 89, undefined], ["readlinkat", 267, 78], ["getcwd", 79, 17], ["chdir", 80, 49], ["fchdir", 81, 50],
  ["getdents", 78, undefined], ["getdents64", 217, 61], ["fcntl", 72, 25], ["dup", 32, 23], ["dup2", 33, undefined],
  ["dup3", 292, 24], ["pipe", 22, undefined], ["pipe2", 293, 59], ["ioctl", 16, 29], ["flock", 73, 32],
  ["fsync", 74, 82], ["fdatasync", 75, 83], ["fadvise64", 221, 223], ["brk", 12, 214], ["mmap", 9, 222],
  ["munmap", 11, 215], ["mprotect", 10, 226], ["mremap", 25, 216], ["madvise", 28, 233], ["mincore", 27, 232],
  ["msync", 26, 227], ["membarrier", 324, 283], ["pkey_alloc", 330, 289], ["pkey_free", 331, 290],
  ["pkey_mprotect", 329, 288], ["execve", 59, 221], ["futex", 202, 98], ["futex_waitv", 449, 449],
  ["futex_wait", 455, 455], ["futex_wake", 454, 454], ["futex_requeue", 456, 456], ["set_robust_list", 273, 99],
  ["get_robust_list", 274, 100], ["set_tid_address", 218, 96], ["rseq", 334, 293], ["gettid", 186, 178],
  ["tgkill", 234, 131], ["tkill", 200, 130], ["sched_yield", 24, 124], ["sched_getaffinity", 204, 123],
  ["sched_getparam", 143, 121], ["sched_getscheduler", 145, 120], ["sched_get_priority_max", 146, 125],
  ["sched_get_priority_min", 147, 126], ["sched_getattr", 315, 275], ["getpriority", 140, 141],
  ["rt_sigaction", 13, 134], ["rt_sigprocmask", 14, 135], ["rt_sigreturn", 15, 139], ["rt_sigsuspend", 130, 133],
  ["rt_sigtimedwait", 128, 137], ["rt_sigpending", 127, 136], ["sigaltstack", 131, 132], ["kill", 62, 129],
  ["restart_syscall", 219, 128], ["pause", 34, undefined], ["alarm", 37, undefined], ["signalfd", 282, undefined],
  ["signalfd4", 289, 74], ["epoll_create", 213, undefined], ["epoll_create1", 291, 20], ["epoll_ctl", 233, 21],
  ["epoll_wait", 232, undefined], ["epoll_pwait", 281, 22], ["epoll_pwait2", 441, 441], ["eventfd", 284, undefined],
  ["eventfd2", 290, 19], ["poll", 7, undefined], ["ppoll", 271, 73], ["select", 23, undefined], ["pselect6", 270, 72],
  ["timerfd_create", 283, 85], ["timerfd_settime", 286, 86], ["timerfd_gettime", 287, 87], ["clock_gettime", 228, 113],
  ["clock_getres", 229, 114], ["clock_nanosleep", 230, 115], ["nanosleep", 35, 101], ["gettimeofday", 96, 169],
  ["time", 201, undefined], ["times", 100, 153], ["getitimer", 36, 102], ["setitimer", 38, 103],
  ["timer_create", 222, 107], ["timer_settime", 223, 110], ["timer_gettime", 224, 108], ["timer_delete", 226, 111],
  ["timer_getoverrun", 225, 109], ["getpid", 39, 172], ["getppid", 110, 173], ["getuid", 102, 174],
  ["geteuid", 107, 175], ["getgid", 104, 176], ["getegid", 108, 177], ["getgroups", 115, 158], ["getresuid", 118, 148],
  ["getresgid", 120, 150], ["getpgrp", 111, undefined], ["getpgid", 121, 155], ["getsid", 124, 156],
  ["uname", 63, 160], ["sysinfo", 99, 179], ["getrlimit", 97, 163], ["setrlimit", 160, 164], ["prlimit64", 302, 261],
  ["getrusage", 98, 165], ["getcpu", 309, 168], ["getrandom", 318, 278], ["prctl", 157, 167],
  ["arch_prctl", 158, undefined], ["umask", 95, 166], ["exit", 60, 93], ["exit_group", 231, 94]
] as const);

const SECCOMP_CLONE_NR: Readonly<Record<"x64" | "arm64", number>> = Object.freeze({ x64: 56, arm64: 220 });
const SECCOMP_CLONE3_NR = 435;
const SECCOMP_GETSOCKNAME_NR = { x64: 51, arm64: 204 } as const;
const SECCOMP_GETSOCKOPT_NR = { x64: 55, arm64: 209 } as const;
const SOL_SOCKET = 1;
const SO_TYPE = 3;
/** x86_64 numbers with this bit set are x32 ABI calls. */
const SECCOMP_X32_SYSCALL_BIT = 0x4000_0000;
const CLONE_THREAD = 0x0001_0000;
/** CLONE_NEWNS, CLONE_NEWCGROUP, CLONE_NEWUTS, CLONE_NEWIPC, CLONE_NEWUSER, CLONE_NEWPID and CLONE_NEWNET. */
const CLONE_NAMESPACE_FLAGS = 0x7e02_0000;
const EPERM = 1;
const ENOSYS = 38;

const BPF_LD_W_ABS = 0x20;
const BPF_ALU_AND_K = 0x54;
const BPF_JMP_JEQ_K = 0x15;
const BPF_JMP_JGE_K = 0x35;
const BPF_RET_K = 0x06;
const SECCOMP_RET_KILL_PROCESS = 0x8000_0000;
const SECCOMP_RET_ERRNO = 0x0005_0000;
const SECCOMP_RET_ALLOW = 0x7fff_0000;
/** Offsets in struct seccomp_data: nr (u32), arch (u32), instruction_pointer (u64), args (u64[6]). */
const SECCOMP_DATA_NR = 0;
const SECCOMP_DATA_ARCH = 4;
/** Low 32-bit words of the first three syscall arguments. */
const SECCOMP_DATA_ARG0_LOW = 16;
const SECCOMP_DATA_ARG1_LOW = 24;
const SECCOMP_DATA_ARG2_LOW = 32;

interface BpfStep {
  readonly code: number;
  readonly k: number;
  readonly jt?: string;
  readonly jf?: string;
}

/**
 * The classic BPF seccomp program the bwrap launcher installs, as the bytes of a `struct sock_filter[]` (8 bytes per
 * instruction, little-endian), for `arch` in `process.arch` naming. In order: a call from another ABI kills the
 * process (an AUDIT_ARCH other than the native one, and on x86_64 an x32 number); clone with CLONE_THREAD set and no
 * namespace flag is allowed and any other clone fails with EPERM; clone3 fails with ENOSYS; each call of
 * ORCHESTRATION_BWRAP_SECCOMP_ALLOW is allowed and every other call fails with EPERM. Getsockname and
 * getsockopt(SOL_SOCKET, SO_TYPE) are allowed only for stdio, which libuv passes as Unix socket pairs.
 * @throws RangeError for an architecture other than x64 and arm64.
 */
export function orchestrationBwrapSeccompProgram(arch: string = process.arch): Buffer {
  if (arch !== "x64" && arch !== "arm64") throw new RangeError(`the bwrap seccomp program supports x64 and arm64, not ${arch}`);
  const steps: BpfStep[] = [];
  const labels = new Map<string, number>();
  const label = (name: string): void => {
    labels.set(name, steps.length);
  };
  steps.push({ code: BPF_LD_W_ABS, k: SECCOMP_DATA_ARCH });
  steps.push({ code: BPF_JMP_JEQ_K, k: ORCHESTRATION_SECCOMP_AUDIT_ARCH[arch], jf: "kill" });
  steps.push({ code: BPF_LD_W_ABS, k: SECCOMP_DATA_NR });
  if (arch === "x64") steps.push({ code: BPF_JMP_JGE_K, k: SECCOMP_X32_SYSCALL_BIT, jt: "kill" });
  steps.push({ code: BPF_JMP_JEQ_K, k: SECCOMP_CLONE_NR[arch], jt: "clone" });
  steps.push({ code: BPF_JMP_JEQ_K, k: SECCOMP_CLONE3_NR, jt: "enosys" });
  steps.push({ code: BPF_JMP_JEQ_K, k: SECCOMP_GETSOCKNAME_NR[arch], jt: "stdio" });
  steps.push({ code: BPF_JMP_JEQ_K, k: SECCOMP_GETSOCKOPT_NR[arch], jt: "socket_type" });
  for (const [, x64, arm64] of ORCHESTRATION_BWRAP_SECCOMP_ALLOW) {
    const nr = arch === "x64" ? x64 : arm64;
    if (nr !== undefined) steps.push({ code: BPF_JMP_JEQ_K, k: nr, jt: "allow" });
  }
  // Default deny: a call the list does not name fails with EPERM, as in the Docker launcher's profile.
  steps.push({ code: BPF_RET_K, k: SECCOMP_RET_ERRNO | EPERM });
  label("allow");
  steps.push({ code: BPF_RET_K, k: SECCOMP_RET_ALLOW });
  label("clone");
  steps.push({ code: BPF_LD_W_ABS, k: SECCOMP_DATA_ARG0_LOW });
  steps.push({ code: BPF_ALU_AND_K, k: CLONE_THREAD | CLONE_NAMESPACE_FLAGS });
  steps.push({ code: BPF_JMP_JEQ_K, k: CLONE_THREAD, jf: "eperm" });
  steps.push({ code: BPF_RET_K, k: SECCOMP_RET_ALLOW });
  // uv_guess_handle needs these two queries to recognize the sockets backing its three inherited streams.
  label("socket_type");
  steps.push({ code: BPF_LD_W_ABS, k: SECCOMP_DATA_ARG1_LOW });
  steps.push({ code: BPF_JMP_JEQ_K, k: SOL_SOCKET, jf: "eperm" });
  steps.push({ code: BPF_LD_W_ABS, k: SECCOMP_DATA_ARG2_LOW });
  steps.push({ code: BPF_JMP_JEQ_K, k: SO_TYPE, jf: "eperm" });
  label("stdio");
  steps.push({ code: BPF_LD_W_ABS, k: SECCOMP_DATA_ARG0_LOW });
  steps.push({ code: BPF_JMP_JGE_K, k: 3, jt: "eperm" });
  steps.push({ code: BPF_RET_K, k: SECCOMP_RET_ALLOW });
  label("eperm");
  steps.push({ code: BPF_RET_K, k: SECCOMP_RET_ERRNO | EPERM });
  label("enosys");
  steps.push({ code: BPF_RET_K, k: SECCOMP_RET_ERRNO | ENOSYS });
  label("kill");
  steps.push({ code: BPF_RET_K, k: SECCOMP_RET_KILL_PROCESS });
  const out = Buffer.alloc(steps.length * 8);
  const offset = (from: number, target: string | undefined): number => {
    if (target === undefined) return 0;
    const to = labels.get(target);
    const jump = to === undefined ? -1 : to - from - 1;
    if (jump < 0 || jump > 255) throw new RangeError(`the seccomp jump from ${from} to ${target} is out of range`);
    return jump;
  };
  steps.forEach((step, index) => {
    out.writeUInt16LE(step.code, index * 8);
    out.writeUInt8(offset(index, step.jt), index * 8 + 2);
    out.writeUInt8(offset(index, step.jf), index * 8 + 3);
    out.writeUInt32LE(step.k >>> 0, index * 8 + 4);
  });
  return out;
}

/** A read-only bind of one host file into the sandbox. */
export interface OrchestrationReadOnlyBind {
  /** The host file, realpath'd. */
  readonly source: string;
  /** Its path inside the sandbox. */
  readonly target: string;
}

/** What the bubblewrap launcher binds and runs, resolved once by its probe. */
export interface OrchestrationBwrapLayout {
  /** Absolute path of bwrap on the host. */
  readonly bwrap: string;
  /** The realpath'd node binary on the host, bound at ORCHESTRATION_BWRAP_NODE_PATH. */
  readonly node: string;
  /** prlimit's path inside the sandbox; it is one of `binds`. */
  readonly prlimit: string;
  /** prlimit, env, their and node's shared libraries, and the loader cache. Files only. */
  readonly binds: readonly OrchestrationReadOnlyBind[];
}

/**
 * The probe source a launcher runs before it is chosen. It reads one JSON line `{"home": <path>}` from stdin
 * (the host directory selected by {@link orchestrationHomeProbeTarget}; argv carries no data), tries to list that
 * directory and reports the size of its env and whether the listing was blocked or read.
 */
export const ORCHESTRATION_LAUNCHER_PROBE_SOURCE =
  'let input = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (chunk) => { input += chunk; });' +
  'process.stdin.on("end", () => { const target = JSON.parse(input).home;' +
  ' if (typeof target !== "string" || !require("node:path").isAbsolute(target)) process.exit(2);' +
  ' let home = "blocked"; try { require("node:fs").readdirSync(target); home = "read"; } catch {}' +
  ' process.stdout.write(JSON.stringify({ probe: "omega-orchestration-launcher", env: Object.keys(process.env).length, home }) + "\\n"); });';

/** The exact stdout of a probe that passed: an empty env and a host directory the child could not list. */
export const ORCHESTRATION_LAUNCHER_PROBE_OUTPUT = '{"probe":"omega-orchestration-launcher","env":0,"home":"blocked"}\n';

/** Permissive node flags: without --permission, the home read in the probe tests the OS layer alone. */
const PROBE_NODE_ARGS: readonly string[] = Object.freeze(["--jitless", "--max-old-space-size=96"]);
const PROBE_TIMEOUT_MS = 15_000;
const LDD_TIMEOUT_MS = 10_000;
const LOADER_CACHE = "/etc/ld.so.cache";
const EXECUTABLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

const BWRAP_ENFORCEMENT: Readonly<Record<keyof OrchestrationOsLimits, string>> = Object.freeze({
  cpuSeconds: "RLIMIT_CPU via prlimit inside the bwrap sandbox (soft = hard, so the kernel sends SIGKILL at the limit)",
  addressSpaceBytes: "RLIMIT_AS via prlimit inside the bwrap sandbox (bounds the heap and off-heap memory node maps)",
  openFiles: "RLIMIT_NOFILE via prlimit inside the bwrap sandbox",
  processes:
    "seccomp via bwrap --seccomp denies fork, vfork, clone without CLONE_THREAD and clone3; RLIMIT_NPROC via prlimit inside the sandbox's fresh user namespace, where it counts only the sandbox's tasks, bounds threads",
  memoryBytes:
    "not a separate limit under bwrap, which has no memory cgroup: RLIMIT_AS bounds the memory the child maps, and seccomp denies memfd allocation, SysV shared memory and SysV and POSIX message queues, whose memory RLIMIT_AS does not count"
});

/**
 * Finds a regular executable by name in ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS only. Its resolved file must be owned
 * by root or the current user and must not be group- or world-writable.
 * @returns the absolute path, or undefined when no fixed directory holds it.
 */
export function findOrchestrationExecutable(name: string): string | undefined {
  if (!regExpTest(EXECUTABLE_NAME, name)) return undefined;
  for (const dir of ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS) {
    const candidate = path.join(dir, name);
    try {
      const stat = statSync(candidate);
      if (!stat.isFile() || (stat.mode & 0o022) !== 0 || !trustedFileOwner(stat.uid)) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`orchestration launch limit ${name} must be a positive integer, got ${String(value)}`);
  return value;
}

function checkSpec(spec: OrchestrationLaunchSpec): void {
  for (const arg of spec.nodeArgs) {
    if (!arg.startsWith("--") || arg === "--" || arg === "--eval" || arg.startsWith("--eval=") || arg === "--print" || arg.startsWith("--print=")) {
      throw new RangeError(`orchestration node args take flags only, got ${JSON.stringify(arg)}`);
    }
  }
}

/** The prlimit arguments for `limits`, ending with `--`. Core dumps are off as well. */
export function orchestrationPrlimitArgs(limits: OrchestrationOsLimits): readonly string[] {
  return [
    `--cpu=${positiveInteger(limits.cpuSeconds, "cpuSeconds")}`,
    `--as=${positiveInteger(limits.addressSpaceBytes, "addressSpaceBytes")}`,
    `--nofile=${positiveInteger(limits.openFiles, "openFiles")}`,
    `--nproc=${positiveInteger(limits.processes, "processes")}`,
    "--core=0",
    "--"
  ];
}

/**
 * The bubblewrap launcher for a resolved layout. Its command runs `bwrap` with an empty env, the flags of
 * ORCHESTRATION_BWRAP_FLAGS, a read-only bind per layout file, the node binary bound read-only at
 * ORCHESTRATION_BWRAP_NODE_PATH, the mounts of ORCHESTRATION_BWRAP_MOUNTS and `--seccomp 3`, then
 * `prlimit <limits> -- /omega/env -i /omega/node <nodeArgs> -e <bootstrap>` inside the sandbox. Some bwrap
 * versions set PWD even with --clearenv; env -i leaves Node with no environment. The seccomp program for `arch`
 * (default: this process's) is the command's extraInput on fd 3.
 * @throws RangeError from command() for an architecture the seccomp program does not support.
 */
export function bwrapOrchestrationLauncher(layout: OrchestrationBwrapLayout, arch: string = process.arch): OrchestrationLauncher {
  const binds = layout.binds.flatMap((bind) => ["--ro-bind", bind.source, bind.target]);
  return {
    kind: "bwrap",
    enforcement: BWRAP_ENFORCEMENT,
    command(spec) {
      checkSpec(spec);
      return {
        file: layout.bwrap,
        args: [
          ...ORCHESTRATION_BWRAP_FLAGS,
          ...binds,
          "--ro-bind",
          layout.node,
          ORCHESTRATION_BWRAP_NODE_PATH,
          ...ORCHESTRATION_BWRAP_MOUNTS,
          "--seccomp",
          String(ORCHESTRATION_BWRAP_SECCOMP_FD),
          "--",
          layout.prlimit,
          ...orchestrationPrlimitArgs(spec.limits),
          BWRAP_ENV_PATH,
          "-i",
          ORCHESTRATION_BWRAP_NODE_PATH,
          ...spec.nodeArgs,
          "-e",
          spec.bootstrapSource
        ],
        env: {},
        extraInput: { fd: ORCHESTRATION_BWRAP_SECCOMP_FD, bytes: orchestrationBwrapSeccompProgram(arch) }
      };
    }
  };
}

/**
 * The shared libraries in `ldd` output, as the absolute paths the loader resolved. In `=>` mappings,
 * the path may contain spaces and ends before the trailing address group. vdso lines are skipped.
 * @throws Error when a library is not found or a line is not understood.
 */
export function parseOrchestrationLddOutput(output: string): readonly string[] {
  const found: string[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || /^linux-(?:vdso|gate)\.so\.\d+ \(0x[0-9a-f]+\)$/u.test(line)) continue;
    if (/^statically linked$/u.test(line)) continue;
    if (/ => not found$/u.test(line)) throw new Error(`a shared library is missing: ${line}`);
    const mapped = /^\S+ => (\/[\S ]+) \(0x[0-9a-f]+\)$/u.exec(line) ?? /^(\/\S+) \(0x[0-9a-f]+\)$/u.exec(line);
    const library = mapped?.[1];
    if (library === undefined) throw new Error(`ldd printed a line that is not a library: ${line.slice(0, 200)}`);
    if (path.posix.normalize(library) !== library) throw new Error(`ldd printed a path that is not normal: ${library}`);
    if (!found.includes(library)) found.push(library);
  }
  return found;
}

function execFileText(file: string, args: readonly string[], signal: AbortSignal | undefined): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { env: { LC_ALL: "C" }, encoding: "utf8", timeout: LDD_TIMEOUT_MS, maxBuffer: 1024 * 1024, ...(signal !== undefined ? { signal } : {}) }, (error, stdout, stderr) => {
      if (error !== null && !/not a dynamic executable/u.test(stderr) && !/not a dynamic executable/u.test(stdout)) {
        reject(new Error(`${path.basename(file)} failed: ${(stderr.trim() || error.message).slice(0, 300)}`));
        return;
      }
      resolve(error !== null ? "" : stdout);
    });
  });
}

function trustedFileOwner(uid: number): boolean {
  return uid === 0 || uid === process.getuid?.();
}

function trustedRegularFile(file: string, what: string): string {
  const real = realpathSync(file);
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error(`${what} ${real} is not a regular file`);
  if ((stat.mode & 0o022) !== 0) throw new Error(`${what} ${real} is group- or world-writable`);
  if (!trustedFileOwner(stat.uid)) throw new Error(`${what} ${real} is not owned by root or the current user`);
  return real;
}

/**
 * Finds bwrap, prlimit, env and ldd in the fixed system dirs, then resolves the file-only sandbox binds:
 * this process's Node binary, prlimit, env, and their libraries and loader cache. The resolved files must be owned
 * by root or the current user and must not be group- or world-writable.
 */
export async function resolveOrchestrationBwrapLayout(
  options: { readonly signal?: AbortSignal } = {}
): Promise<{ readonly ok: true; readonly layout: OrchestrationBwrapLayout } | { readonly ok: false; readonly message: string }> {
  const bwrap = findOrchestrationExecutable("bwrap");
  if (bwrap === undefined) return { ok: false, message: `bubblewrap (bwrap) is not installed in ${ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS.join(", ")}` };
  const prlimit = findOrchestrationExecutable("prlimit");
  if (prlimit === undefined) return { ok: false, message: `prlimit (util-linux) is not installed in ${ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS.join(", ")}` };
  const env = findOrchestrationExecutable("env");
  if (env === undefined) return { ok: false, message: `env is not installed in ${ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS.join(", ")}` };
  const ldd = findOrchestrationExecutable("ldd");
  if (ldd === undefined) return { ok: false, message: `ldd is not installed in ${ORCHESTRATION_SYSTEM_EXECUTABLE_DIRS.join(", ")}` };
  try {
    const { ownCliCommand } = await import("@omega/studio"); const node = trustedRegularFile(ownCliCommand(import.meta.url, []).command, "the node binary");
    const prlimitReal = trustedRegularFile(prlimit, "prlimit");
    const envReal = trustedRegularFile(env, "env");
    const linked = await Promise.all([node, prlimitReal, envReal].map((file) => execFileText(ldd, [file], options.signal)));
    const libraries = linked.flatMap(parseOrchestrationLddOutput);
    const binds: OrchestrationReadOnlyBind[] = [{ source: prlimitReal, target: prlimit }, { source: envReal, target: BWRAP_ENV_PATH }];
    for (const library of libraries) {
      if (binds.some((bind) => bind.target === library)) continue;
      binds.push({ source: trustedRegularFile(library, "the shared library"), target: library });
    }
    let cache: string | undefined;
    try {
      cache = trustedRegularFile(LOADER_CACHE, "the loader cache");
    } catch {
      cache = undefined;
    }
    if (cache !== undefined) binds.push({ source: cache, target: LOADER_CACHE });
    return { ok: true, layout: { bwrap, node, prlimit, binds } };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Runs `launcher` on ORCHESTRATION_LAUNCHER_PROBE_SOURCE under ORCHESTRATION_CHILD_OS_LIMITS with node flags that
 * leave Node's permission model off, and writes the host directory selected by {@link orchestrationHomeProbeTarget}
 * to stdin as one JSON line, then ends stdin. It passes when the child prints exactly
 * ORCHESTRATION_LAUNCHER_PROBE_OUTPUT (an empty env and a directory it could not list) and exits 0.
 */
export async function probeOrchestrationLauncher(
  launcher: OrchestrationLauncher,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {}
): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
  if (options.signal?.aborted === true) return { ok: false, message: "the probe was aborted" };
  let command: OrchestrationLaunchCommand;
  try {
    command = launcher.command({ nodeArgs: PROBE_NODE_ARGS, bootstrapSource: ORCHESTRATION_LAUNCHER_PROBE_SOURCE, limits: ORCHESTRATION_CHILD_OS_LIMITS });
  } catch (error) {
    return { ok: false, message: `the probe command could not be built: ${error instanceof Error ? error.message : String(error)}` };
  }
  const cwd = mkdtempSync(path.join(tmpdir(), "omega-orchestration-probe-"));
  try {
    const home = orchestrationHomeProbeTarget(cwd);
    return await new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      let child: ChildProcessWithoutNullStreams | undefined;
      const finish = (result: { readonly ok: true } | { readonly ok: false; readonly message: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        resolve(result);
      };
      const onAbort = (): void => finish({ ok: false, message: "the probe was aborted" });
      const timer = setTimeout(() => finish({ ok: false, message: `the probe did not finish within ${options.timeoutMs ?? PROBE_TIMEOUT_MS} ms` }), options.timeoutMs ?? PROBE_TIMEOUT_MS);
      timer.unref?.();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        child = spawnOrchestrationLaunch(command, cwd);
      } catch (error) {
        finish({ ok: false, message: `the launcher did not start: ${error instanceof Error ? error.message : String(error)}` });
        return;
      }
      child.stdin.on("error", () => undefined);
      child.stdin.end(`${JSON.stringify({ home })}\n`);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < 4096) stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 4096) stderr += chunk;
      });
      child.on("error", (error) => finish({ ok: false, message: `the launcher did not start: ${error.message}` }));
      child.on("close", (code, signal) => {
        if (code === 0 && stdout === ORCHESTRATION_LAUNCHER_PROBE_OUTPUT) {
          finish({ ok: true });
          return;
        }
        const tail = stderr.split("\n").map((line) => line.trim()).filter((line) => line.length > 0 && !/ExperimentalWarning|--trace-warnings/u.test(line)).slice(-2).join(" | ");
        const status = signal !== null ? `signal ${signal}` : `code ${String(code)}`;
        const detail = code === 0 ? `: unexpected output ${stdout.trim().slice(0, 300)}` : tail.length > 0 ? `: ${tail.slice(0, 300)}` : "";
        finish({ ok: false, message: `the probe exited with ${status}${detail}` });
      });
    });
  } finally {
    command.cleanup?.();
    rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * Returns the host home path, canonicalized if it exists. If home is `/`, use the fresh host launch directory
 * instead: the child's sandbox has its own readable `/`, but must not expose that host directory.
 */
export function orchestrationHomeProbeTarget(cwd: string): string {
  let home = path.resolve(homedir() || "/");
  try {
    home = realpathSync(home);
  } catch {
    // The absolute path still checks for an unexpected directory at that location in the sandbox.
  }
  return home === path.parse(home).root ? realpathSync(cwd) : home;
}

/** An absent AppArmor setting does not block bubblewrap; an enabled or unreadable setting does. */
function appArmorUserNamespaceBlocker(): string | undefined {
  const setting = "kernel.apparmor_restrict_unprivileged_userns";
  try {
    if (readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1") {
      return `bubblewrap needs unprivileged user namespaces, but this host restricts them (${setting}=1). Use the Docker backend.`;
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    return `bubblewrap needs unprivileged user namespaces, but cannot read ${setting}. Use the Docker backend.`;
  }
  return undefined;
}

/** Resolves and probes bubblewrap only if the AppArmor user namespace setting is absent or readable and unrestricted. */
export async function probeBwrapOrchestrationLauncher(
  options: { readonly signal?: AbortSignal } = {}
): Promise<{ readonly ok: true; readonly launcher: OrchestrationLauncher } | { readonly ok: false; readonly message: string }> {
  const blocker = appArmorUserNamespaceBlocker();
  if (blocker !== undefined) return { ok: false, message: blocker };
  const layout = await resolveOrchestrationBwrapLayout(options);
  if (!layout.ok) return layout;
  const launcher = bwrapOrchestrationLauncher(layout.layout);
  const probe = await probeOrchestrationLauncher(launcher, options);
  return probe.ok ? { ok: true, launcher } : { ok: false, message: `the bwrap probe failed: ${probe.message}` };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Picks the launcher for this platform. darwin, win32 and every platform other than linux get ok:false and nothing is
 * spawned. On linux: bwrap when its AppArmor check and runtime probe pass, else Docker when its probe passes,
 * else ok:false naming the blockers and what to install. `workspaceRoot` is the folder the chat's sandboxed commands can
 * write: a container CLI must not take its settings from it. No option selects a launcher, and no result is an
 * unconfined launcher.
 */
export async function resolveOrchestrationLauncher(
  options: { readonly signal?: AbortSignal; readonly workspaceRoot?: string } = {}
): Promise<OrchestrationLauncherChoice> {
  const platform = process.platform;
  if (platform === "darwin") return { ok: false, message: ORCHESTRATION_DARWIN_UNAVAILABLE_MESSAGE, tried: [] };
  if (platform === "win32") {
    return { ok: false, message: "orchestration scripts do not run on Windows: this build has no OS sandbox for the script child there", tried: [] };
  }
  if (platform !== "linux") return { ok: false, message: `orchestration scripts have no OS sandbox on platform ${platform}`, tried: [] };
  const probeOptions = options.signal !== undefined ? { signal: options.signal } : {};
  const tried: string[] = [];
  const bwrap = await probeBwrapOrchestrationLauncher(probeOptions).catch((error: unknown) => ({ ok: false as const, message: message(error) }));
  if (bwrap.ok && bwrap.launcher.kind === "bwrap") return { ok: true, launcher: bwrap.launcher, tried: ["bwrap: probe passed"] };
  tried.push(`bwrap: ${bwrap.ok ? "not a bwrap launcher" : bwrap.message}`);
  if (options.signal?.aborted === true) return { ok: false, message: "the launcher choice was aborted", tried };
  const docker = await probeDockerOrchestrationLauncher({
    ...probeOptions,
    ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {})
  }).catch((error: unknown) => ({ ok: false as const, message: message(error) }));
  if (docker.ok && (docker.launcher.kind === "docker" || docker.launcher.kind === "podman")) return { ok: true, launcher: docker.launcher, tried: [...tried, `${docker.launcher.kind}: probe passed`] };
  tried.push(`docker/podman: ${docker.ok ? "not a Docker-compatible launcher" : docker.message}`);
  return {
    ok: false,
    message:
      "orchestration scripts need an OS sandbox and none passed its probe on this host. Install bubblewrap (bwrap) and " +
      "util-linux prlimit on a host that permits unprivileged user namespaces, or Docker with the pinned node image " +
      `(docker pull ${ORCHESTRATION_DOCKER_IMAGE}). Tried: ${tried.join("; ")}`,
    tried
  };
}

function checkLaunchCwd(cwd: string): void {
  const stat = lstatSync(cwd);
  if (!stat.isDirectory()) throw new Error(`the launch cwd ${cwd} is not a directory`);
  if ((stat.mode & 0o777) !== 0o700) throw new Error(`the launch cwd ${cwd} is not mode 0700`);
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error(`the launch cwd ${cwd} is not owned by this user`);
  if (readdirSync(cwd).length !== 0) throw new Error(`the launch cwd ${cwd} is not empty`);
}

/**
 * Spawns a launch command: stdio pipes for fds 0-2, plus a pipe at fd 3 when the command has extraInput, and no
 * other fd; the env of `command.env` only; and `cwd`, which must be an empty directory of mode 0700 owned by this
 * user. The extraInput bytes are written to fd 3 and the pipe is ended, then closed on this side; a launcher that
 * exits before reading them does not raise an error here.
 * @throws Error when the file is not absolute, the extra fd is not 3 or the cwd fails its check; nothing is spawned
 * then.
 */
export function spawnOrchestrationLaunch(command: OrchestrationLaunchCommand, cwd: string): ChildProcessWithoutNullStreams {
  if (!path.isAbsolute(command.file)) throw new Error(`the launcher path ${command.file} is not absolute`);
  const extra = command.extraInput;
  if (extra !== undefined && extra.fd !== ORCHESTRATION_BWRAP_SECCOMP_FD) throw new Error(`the extra launch fd must be ${ORCHESTRATION_BWRAP_SECCOMP_FD}, got ${String(extra.fd)}`);
  checkLaunchCwd(cwd);
  const options = { env: { ...command.env }, cwd, shell: false, windowsHide: true } as const;
  if (extra === undefined) return spawn(command.file, [...command.args], { ...options, stdio: ["pipe", "pipe", "pipe"] });
  const child = spawn(command.file, [...command.args], { ...options, stdio: ["pipe", "pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  const stream = child.stdio[ORCHESTRATION_BWRAP_SECCOMP_FD] as Duplex | null | undefined;
  if (stream !== null && stream !== undefined) {
    stream.on("error", () => undefined);
    stream.end(Buffer.from(extra.bytes), () => stream.destroy());
  }
  return child;
}
