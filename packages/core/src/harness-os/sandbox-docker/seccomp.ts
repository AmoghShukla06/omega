/**
 * @module harness-os/sandbox-docker/seccomp
 *
 * Explicit seccomp and AppArmor profile validation and the built-in hardened
 * `omega-strict` OCI seccomp profile generator. Fail-closed: `"unconfined"` and
 * malformed option values are always refused before any container launch.
 */
import { regExpTest } from "../../own-fields.js";
import { ContainerSandboxError } from "./types.js";

/** High-risk Linux syscalls denied by the built-in `omega-strict` seccomp profile. */
export const OMEGA_STRICT_SECCOMP_DENIED_SYSCALLS: readonly string[] = Object.freeze([
  "add_key",
  "bpf",
  "delete_module",
  "finit_module",
  "init_module",
  "io_uring_enter",
  "io_uring_register",
  "io_uring_setup",
  "kexec_file_load",
  "kexec_load",
  "keyctl",
  "mount",
  "name_to_handle_at",
  "open_by_handle_at",
  "perf_event_open",
  "pivot_root",
  "process_vm_readv",
  "process_vm_writev",
  "ptrace",
  "reboot",
  "request_key",
  "setns",
  "swapoff",
  "swapon",
  "umount2",
  "unshare",
  "userfaultfd"
]);

/**
 * The calls Docker's default seccomp profile allows without conditions (moby v27.5.1, `profiles/seccomp/default.json`),
 * kept to the names x86_64 and aarch64 have. The `omega-strict` profile allows these, minus its own denials, and
 * refuses everything else, so it is never wider than Docker's default.
 */
const DOCKER_DEFAULT_ALLOWED_SYSCALLS: readonly string[] = Object.freeze(`
  accept accept4 access adjtimex alarm bind brk cachestat capget capset chdir chmod chown clock_adjtime
  clock_adjtime64 clock_getres clock_getres_time64 clock_gettime clock_gettime64 clock_nanosleep
  clock_nanosleep_time64 close close_range connect copy_file_range creat dup dup2 dup3 epoll_create epoll_create1
  epoll_ctl epoll_ctl_old epoll_pwait epoll_pwait2 epoll_wait epoll_wait_old eventfd eventfd2 execve execveat
  exit exit_group faccessat faccessat2 fadvise64 fadvise64_64 fallocate fanotify_mark fchdir fchmod fchmodat
  fchmodat2 fchown fchownat fcntl fcntl64 fdatasync fgetxattr flistxattr flock fork fremovexattr fsetxattr fstat
  fstat64 fstatat64 fstatfs fstatfs64 fsync ftruncate ftruncate64 futex futex_requeue futex_time64 futex_wait
  futex_waitv futex_wake futimesat get_robust_list get_thread_area getcpu getcwd getdents getdents64 getegid
  geteuid getgid getgroups getitimer getpeername getpgid getpgrp getpid getppid getpriority getrandom getresgid
  getresuid getrlimit getrusage getsid getsockname getsockopt gettid gettimeofday getuid getxattr
  inotify_add_watch inotify_init inotify_init1 inotify_rm_watch io_cancel io_destroy io_getevents io_pgetevents
  io_pgetevents_time64 io_setup io_submit ioctl ioprio_get ioprio_set kill landlock_add_rule
  landlock_create_ruleset landlock_restrict_self lchown lgetxattr link linkat listen listxattr llistxattr
  lremovexattr lseek lsetxattr lstat lstat64 madvise map_shadow_stack membarrier memfd_create memfd_secret
  mincore mkdir mkdirat mknod mknodat mlock mlock2 mlockall mmap mmap2 mprotect mq_getsetattr mq_notify mq_open
  mq_timedreceive mq_timedreceive_time64 mq_timedsend mq_timedsend_time64 mq_unlink mremap msgctl msgget msgrcv
  msgsnd msync munlock munlockall munmap name_to_handle_at nanosleep newfstatat open openat openat2 pause
  pidfd_open pidfd_send_signal pipe pipe2 pkey_alloc pkey_free pkey_mprotect poll ppoll ppoll_time64 prctl
  pread64 preadv preadv2 prlimit64 process_mrelease pselect6 pselect6_time64 pwrite64 pwritev pwritev2 read
  readahead readlink readlinkat readv recvfrom recvmmsg recvmmsg_time64 recvmsg remap_file_pages removexattr
  rename renameat renameat2 restart_syscall rmdir rseq rt_sigaction rt_sigpending rt_sigprocmask rt_sigqueueinfo
  rt_sigreturn rt_sigsuspend rt_sigtimedwait rt_sigtimedwait_time64 rt_tgsigqueueinfo sched_get_priority_max
  sched_get_priority_min sched_getaffinity sched_getattr sched_getparam sched_getscheduler sched_rr_get_interval
  sched_rr_get_interval_time64 sched_setaffinity sched_setattr sched_setparam sched_setscheduler sched_yield
  seccomp select semctl semget semop semtimedop semtimedop_time64 sendfile sendfile64 sendmmsg sendmsg sendto
  set_robust_list set_thread_area set_tid_address setfsgid setfsuid setgid setgroups setitimer setpgid
  setpriority setregid setresgid setresuid setreuid setrlimit setsid setsockopt setuid setxattr shmat shmctl
  shmdt shmget shutdown sigaltstack signalfd signalfd4 socketpair splice stat stat64 statfs statfs64 statx
  symlink symlinkat sync sync_file_range syncfs sysinfo tee tgkill time timer_create timer_delete
  timer_getoverrun timer_gettime timer_gettime64 timer_settime timer_settime64 timerfd_create timerfd_gettime
  timerfd_gettime64 timerfd_settime timerfd_settime64 times tkill truncate truncate64 umask uname unlink unlinkat
  utime utimensat utimensat_time64 utimes vfork vmsplice wait4 waitid write writev
`.split("\n").flatMap((line) => line.trim().split(" ")).filter((name) => name.length > 0));

/** The flags of a `clone` that makes a namespace (CLONE_NEWNS, NEWCGROUP, NEWUTS, NEWIPC, NEWUSER, NEWPID, NEWNET). */
const CLONE_NAMESPACE_FLAGS = 0x7e02_0000;
/** The `personality` values Docker's default profile allows: the Linux default, UNAME26, READ_IMPLIES_EXEC and the query. */
const ALLOWED_PERSONALITIES: readonly number[] = Object.freeze([0x0, 0x8, 0x2_0000, 0x2_0008, 0xffff_ffff]);
/** `socket` is allowed for every address family but AF_VSOCK, as in Docker's default profile. */
const AF_VSOCK = 40;
const EPERM = 1;
const ENOSYS = 38;

/** OCI seccomp profile JSON document generated by {@link buildStrictSeccompProfile}: deny by default, allow by list. */
export interface ContainerSeccompProfileDocument {
  readonly defaultAction: "SCMP_ACT_ERRNO";
  /** The errno a call no rule allows fails with (`EPERM`). */
  readonly defaultErrnoRet: number;
  readonly architectures: readonly ("SCMP_ARCH_X86_64" | "SCMP_ARCH_AARCH64")[];
  readonly syscalls: readonly {
    readonly names: readonly string[];
    readonly action: "SCMP_ACT_ALLOW" | "SCMP_ACT_ERRNO";
    readonly errnoRet?: number;
    readonly args?: readonly {
      readonly index: number;
      readonly value: number;
      readonly valueTwo?: number;
      readonly op: "SCMP_CMP_EQ" | "SCMP_CMP_NE" | "SCMP_CMP_MASKED_EQ";
    }[];
  }[];
}

const VALID_SECCOMP_VALUE = /^[a-zA-Z0-9._:/-]{1,512}$/u;
const VALID_APPARMOR_VALUE = /^[a-zA-Z0-9._:/-]{1,128}$/u;
const VALID_SYSCALL_NAME = /^[a-z][a-z0-9_]{0,63}$/u;

/**
 * Validate a `--security-opt seccomp=<profile>` value.
 * Refuses `"unconfined"` (case-insensitive), empty strings, control characters,
 * whitespace, commas, or `=` option-smuggling characters.
 */
export function validateSeccompProfile(profile: unknown): string {
  if (typeof profile !== "string") {
    throw new ContainerSandboxError("invalid_config", "Container seccompProfile must be a non-empty string.");
  }
  const trimmed = profile.trim();
  if (trimmed.length === 0 || trimmed !== profile || !regExpTest(VALID_SECCOMP_VALUE, trimmed)) {
    throw new ContainerSandboxError(
      "invalid_config",
      "Container seccompProfile contains invalid characters or whitespace."
    );
  }
  if (trimmed.toLowerCase() === "unconfined") {
    throw new ContainerSandboxError(
      "invalid_config",
      'Container seccompProfile "unconfined" is refused: seccomp confinement cannot be disabled.'
    );
  }
  return trimmed;
}

/**
 * Validate a `--security-opt apparmor=<profile>` value.
 * Refuses `"unconfined"` (case-insensitive) and malformed profile names.
 */
export function validateAppArmorProfile(profile: unknown): string {
  if (typeof profile !== "string") {
    throw new ContainerSandboxError("invalid_config", "Container apparmorProfile must be a non-empty string.");
  }
  const trimmed = profile.trim();
  if (trimmed.length === 0 || trimmed !== profile || !regExpTest(VALID_APPARMOR_VALUE, trimmed)) {
    throw new ContainerSandboxError(
      "invalid_config",
      "Container apparmorProfile contains invalid characters or whitespace."
    );
  }
  if (trimmed.toLowerCase() === "unconfined") {
    throw new ContainerSandboxError(
      "invalid_config",
      'Container apparmorProfile "unconfined" is refused: AppArmor confinement cannot be disabled.'
    );
  }
  return trimmed;
}

/**
 * Build the deterministic `omega-strict` OCI seccomp profile. It denies by default with `EPERM` and allows Docker's
 * default list minus {@link OMEGA_STRICT_SECCOMP_DENIED_SYSCALLS} (container-escape, kernel-module, tracing, mount,
 * namespace, keyring and `io_uring` calls) and `extraDeniedSyscalls`. As in Docker's default profile for a container
 * without CAP_SYS_ADMIN, `clone` is allowed only without namespace flags and `clone3` always fails with ENOSYS (libc
 * falls back to `clone`); `socket` refuses AF_VSOCK, `personality` takes only Docker's values, and `arch_prctl` is allowed.
 */
export function buildStrictSeccompProfile(
  options: { readonly extraDeniedSyscalls?: readonly string[] } = {}
): ContainerSeccompProfileDocument {
  const denied = new Set<string>(OMEGA_STRICT_SECCOMP_DENIED_SYSCALLS);
  const extra = Object.hasOwn(options, "extraDeniedSyscalls") ? options.extraDeniedSyscalls : undefined;
  if (extra !== undefined) {
    if (!Array.isArray(extra)) {
      throw new ContainerSandboxError("invalid_config", "extraDeniedSyscalls must be an array of syscall names.");
    }
    for (const name of extra) {
      if (typeof name !== "string" || !regExpTest(VALID_SYSCALL_NAME, name)) {
        throw new ContainerSandboxError("invalid_config", `Invalid syscall name in extraDeniedSyscalls: ${String(name)}`);
      }
      denied.add(name);
    }
  }
  const allow = (name: string): boolean => !denied.has(name);
  const rule = (names: readonly string[], action: "SCMP_ACT_ALLOW" | "SCMP_ACT_ERRNO", fields: Pick<ContainerSeccompProfileDocument["syscalls"][number], "errnoRet" | "args"> = {}) =>
    Object.freeze({ names: Object.freeze([...names]), action, ...fields });
  const syscalls = [
    rule([...DOCKER_DEFAULT_ALLOWED_SYSCALLS, "arch_prctl"].filter(allow).sort(), "SCMP_ACT_ALLOW"),
    ...(allow("socket") ? [rule(["socket"], "SCMP_ACT_ALLOW", { args: [{ index: 0, value: AF_VSOCK, op: "SCMP_CMP_NE" }] })] : []),
    ...(allow("personality") ? ALLOWED_PERSONALITIES.map((value) => rule(["personality"], "SCMP_ACT_ALLOW", { args: [{ index: 0, value, op: "SCMP_CMP_EQ" }] })) : []),
    ...(allow("clone") ? [rule(["clone"], "SCMP_ACT_ALLOW", { args: [{ index: 0, value: CLONE_NAMESPACE_FLAGS, valueTwo: 0, op: "SCMP_CMP_MASKED_EQ" }] })] : []),
    // Never allowed, listed or not: ENOSYS (not EPERM) is the refusal libc falls back to `clone` on.
    rule(["clone3"], "SCMP_ACT_ERRNO", { errnoRet: ENOSYS })
  ];
  return Object.freeze({
    defaultAction: "SCMP_ACT_ERRNO" as const,
    defaultErrnoRet: EPERM,
    architectures: Object.freeze(["SCMP_ARCH_X86_64", "SCMP_ARCH_AARCH64"] as const),
    syscalls: Object.freeze(syscalls)
  });
}

/** Serialize {@link buildStrictSeccompProfile} to canonical formatted JSON ready for `--security-opt seccomp=<path>`. */
export function buildStrictSeccompProfileJson(
  options: { readonly extraDeniedSyscalls?: readonly string[] } = {}
): string {
  return `${JSON.stringify(buildStrictSeccompProfile(options), null, 2)}\n`;
}
