/**
 * @module sandbox-linux-landlock
 *
 * Linux kernel Landlock LSM confinement for child commands spawned by LocalSandbox.
 * Works unprivileged on Linux kernel >= 5.13 (Debian 12 ABI >= 3, Ubuntu 24.04 ABI >= 4-8),
 * including Ubuntu 24.04 hosts where `kernel.apparmor_restrict_unprivileged_userns=1` blocks `unshare`.
 *
 * - Filesystem write confinement (ABI >= 1): denies all filesystem writes/deletes/renames/creates
 *   outside the explicit `writableRoots` (workspace + extraWritablePaths + sandbox private temp dir)
 *   and safe character device nodes (`/dev/null`, `/dev/zero`, `/dev/full`, `/dev/tty`, `/dev/pts`).
 * - TCP rules (ABI >= 4), applied only when a caller asks for them: `none` denies TCP connect/bind,
 *   `egress` allows only `CONNECT_TCP` to the proxy port. Landlock filters TCP by port alone (any
 *   host, and UDP stays open), so a sandbox network policy never relies on it: without a network
 *   namespace, network `none` / `egress` are refused (see sandbox-network-confinement.ts).
 * - Scopes (ABI >= 6), always: the command cannot connect to an abstract Unix socket or signal a
 *   process outside its own Landlock domain, so it cannot hand work to a host process through either.
 *   Landlock does not govern a Unix socket with a path; on Linux the mount namespace hides those.
 * - Unix sockets (`denyUnixSockets`, for an unattended command no mount namespace hides the host's from): a seccomp filter makes
 *   `socket(AF_UNIX)` and a datagram `socketpair` fail with EACCES, so the command cannot reach any host
 *   Unix socket, with a path or abstract (a user service manager, a container daemon, an agent), and
 *   `io_uring_setup` fail with ENOSYS, since io_uring makes sockets past seccomp. A stream `socketpair`
 *   (a pipe between the command's own processes) still works. Whatever opens a Unix socket fails: ssh-agent,
 *   docker, tmux, git credential-cache, syslog, the tsx CLI, Python's multiprocessing.Manager, a local IPC server.
 *
 * Python always runs isolated (`-I -S`): no script directory, working directory, user site or
 * `PYTHON*` variable on the import path, so a `json.py`, `struct.py` or `ctypes.py` planted in the
 * workspace (the command's working directory) cannot run before `landlock_restrict_self`.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";

const PYTHON3_CANDIDATES = ["/usr/bin/python3", "/bin/python3", "/usr/local/bin/python3"] as const;

/** Isolated mode (`-I`: no cwd/script dir, user site or PYTHON* variables) and no `site` import (`-S`). */
export const LINUX_LANDLOCK_PYTHON_FLAGS = ["-I", "-S"] as const;

export type LinuxLandlockProbe =
  | { readonly ok: true; readonly abi: number; readonly pythonPath: string }
  | { readonly ok: false; readonly reason: string };

const PROBE_SCRIPT = [
  "import ctypes, sys",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "abi = libc.syscall(444, 0, 0, 1)",
  "if abi <= 0:",
  "    sys.stderr.write(f'errno={ctypes.get_errno()}')",
  "    sys.exit(1)",
  "sys.stdout.write(str(abi))",
].join("\n");

/**
 * The seccomp filter behind `denyUnixSockets`, as lines of the activator: per audit architecture (the host's own and the
 * 32-bit or x32 one it also runs), each `(syscall, rule)` returns EACCES (`socket` of AF_UNIX, a `socketpair` of
 * SOCK_DGRAM or SOCK_RAW, i386 `socketcall` SOCKET/SOCKETPAIR, whose arguments seccomp cannot read) or ENOSYS (`io_uring_setup`);
 * everything else is allowed, and a syscall of any other architecture kills the process. A machine with no table
 * here fails closed (exit 126). AF_UNIX makes a SOCK_RAW pair a datagram pair, so that type is refused too.
 */
const UNIX_SOCKET_FILTER_LINES = [
  "if deny_unix:",
  "    X32 = 0x40000000",
  "    S, P, C, U = 'socket', 'pair', 'call', 'uring'",
  "    tables = {",
  "        'x86_64': {0xC000003E: [(41, S), (53, P), (425, U), (X32 | 41, S), (X32 | 53, P), (X32 | 425, U)], 0x40000003: [(359, S), (360, P), (102, C), (425, U)]},",
  "        'aarch64': {0xC00000B7: [(198, S), (199, P), (425, U)], 0x40000028: [(281, S), (288, P), (425, U)]},",
  "        'riscv64': {0xC00000F3: [(198, S), (199, P), (425, U)]},",
  "    }",
  "    table = tables.get(os.uname().machine)",
  "    if table is None:",
  "        sys.stderr.write(f'omega-landlock: no Unix socket filter for {os.uname().machine}\\n')",
  "        sys.exit(126)",
  "    # (argument offset in seccomp_data, mask, value): args[0] is at 16, args[1] at 24 (low 32 bits, little-endian).",
  "    checks = {S: [(16, 0, 1)], P: [(24, 0xF, 2), (24, 0xF, 3)], C: [(16, 0, 1), (16, 0, 8)], U: []}",
  "    def syscall_rule(nr, kind):",
  "        ret = 0x00050000 | (38 if kind == U else 13)",
  "        body = []",
  "        for offset, mask, value in checks[kind]:",
  "            body += [(0x20, 0, 0, offset)] + ([(0x54, 0, 0, mask)] if mask else []) + [(0x15, 0, 1, value), (0x06, 0, 0, ret)]",
  "        body = body or [(0x06, 0, 0, ret)]",
  "        return [(0x20, 0, 0, 0), (0x15, 0, len(body), nr)] + body",
  "    prog = []",
  "    for arch, rules in table.items():",
  "        block = [op for nr, kind in rules for op in syscall_rule(nr, kind)] + [(0x06, 0, 0, 0x7FFF0000)]",
  "        prog += [(0x20, 0, 0, 4), (0x15, 0, len(block), arch)] + block",
  "    prog.append((0x06, 0, 0, 0x80000000))",
  "    code = ctypes.create_string_buffer(b''.join(struct.pack('<HBBI', *op) for op in prog))",
  "    class Prog(ctypes.Structure):",
  "        _fields_ = [('len', ctypes.c_ushort), ('filter', ctypes.c_void_p)]",
  "    fprog = Prog(len(prog), ctypes.addressof(code))",
  "    if libc.prctl(22, 2, ctypes.byref(fprog), 0, 0) != 0:",
  "        sys.stderr.write(f'omega-landlock: seccomp filter failed errno={ctypes.get_errno()}\\n')",
  "        sys.exit(126)",
] as const;

/**
 * Self-contained Python Landlock activator. Fails closed (exit 126) on any syscall error
 * before executing the target command via os.execvp.
 */
export const LINUX_LANDLOCK_EXEC_SCRIPT = [
  "import ctypes, json, os, struct, sys",
  "roots = json.loads(sys.argv[1])",
  "net_mode = sys.argv[2]",
  "proxy_port = int(sys.argv[3])",
  "deny_unix = sys.argv[4] == 'deny-unix'",
  "cmd = sys.argv[5:]",
  "if not cmd:",
  "    sys.exit(126)",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "SYS_CREATE = 444",
  "SYS_ADD = 445",
  "SYS_RESTRICT = 446",
  "PR_SET_NO_NEW_PRIVS = 38",
  "RULE_PATH_BENEATH = 1",
  "RULE_NET_PORT = 2",
  "SCOPE_ABSTRACT_UNIX_SOCKET = 1",
  "SCOPE_SIGNAL = 2",
  "abi = libc.syscall(SYS_CREATE, 0, 0, 1)",
  "if abi <= 0:",
  "    sys.stderr.write(f'omega-landlock: unavailable abi={abi} errno={ctypes.get_errno()}\\n')",
  "    sys.exit(126)",
  "fs_file_write = (1 << 1) | ((1 << 14) if abi >= 3 else 0)",
  "fs_dir_write = (1 << 1) | (1 << 4) | (1 << 5) | (1 << 6) | (1 << 7) | (1 << 8) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 12)",
  "if abi >= 2:",
  "    fs_dir_write |= (1 << 13)",
  "if abi >= 3:",
  "    fs_dir_write |= (1 << 14)",
  "handled_fs = fs_dir_write if roots is not None else 0",
  "handled_net = ((1 << 0) | (1 << 1)) if (net_mode in ('none', 'egress') and abi >= 4) else 0",
  "if net_mode in ('none', 'egress') and abi < 4:",
  "    sys.stderr.write(f'omega-landlock: network confinement requires Landlock ABI >= 4 (got {abi})\\n')",
  "    sys.exit(126)",
  "if abi >= 6:",
  "    attr = struct.pack('<QQQ', handled_fs, handled_net, SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL)",
  "elif abi >= 4:",
  "    attr = struct.pack('<QQ', handled_fs, handled_net)",
  "else:",
  "    attr = struct.pack('<Q', handled_fs)",
  "rfd = libc.syscall(SYS_CREATE, ctypes.c_char_p(attr), len(attr), 0)",
  "if rfd < 0:",
  "    sys.stderr.write(f'omega-landlock: create_ruleset failed errno={ctypes.get_errno()}\\n')",
  "    sys.exit(126)",
  "if roots is not None:",
  "    allow_paths = list(roots) + ['/dev/null', '/dev/zero', '/dev/full', '/dev/tty', '/dev/pts']",
  "    for p in allow_paths:",
  "        if not os.path.exists(p):",
  "            continue",
  "        try:",
  "            fd = os.open(p, os.O_PATH | os.O_CLOEXEC)",
  "        except OSError:",
  "            continue",
  "        try:",
  "            rights = fs_dir_write if os.path.isdir(p) else fs_file_write",
  "            rule = struct.pack('<Qi', rights, fd)",
  "            rc = libc.syscall(SYS_ADD, rfd, RULE_PATH_BENEATH, ctypes.c_char_p(rule), 0)",
  "            if rc != 0:",
  "                sys.stderr.write(f'omega-landlock: add_rule path failed errno={ctypes.get_errno()}\\n')",
  "                sys.exit(126)",
  "        finally:",
  "            os.close(fd)",
  "if net_mode == 'egress' and handled_net != 0:",
  "    if proxy_port <= 0 or proxy_port > 65535:",
  "        sys.stderr.write('omega-landlock: invalid egress proxy port\\n')",
  "        sys.exit(126)",
  "    net_rule = struct.pack('<QQ', (1 << 1), proxy_port)",
  "    rc = libc.syscall(SYS_ADD, rfd, RULE_NET_PORT, ctypes.c_char_p(net_rule), 0)",
  "    if rc != 0:",
  "        sys.stderr.write(f'omega-landlock: add_rule net failed errno={ctypes.get_errno()}\\n')",
  "        sys.exit(126)",
  "if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:",
  "    sys.stderr.write(f'omega-landlock: prctl NO_NEW_PRIVS failed errno={ctypes.get_errno()}\\n')",
  "    sys.exit(126)",
  "if libc.syscall(SYS_RESTRICT, rfd, 0) != 0:",
  "    sys.stderr.write(f'omega-landlock: restrict_self failed errno={ctypes.get_errno()}\\n')",
  "    sys.exit(126)",
  "os.close(rfd)",
  ...UNIX_SOCKET_FILTER_LINES,
  "os.execvp(cmd[0], cmd)",
].join("\n");


let cachedLandlockProbe: LinuxLandlockProbe | undefined;

function firstExecutable(
  candidates: readonly string[],
  hasExecutable?: (candidate: string) => boolean,
): string | undefined {
  const check =
    hasExecutable ??
    ((candidate: string) => {
      try {
        accessSync(candidate, fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  return candidates.find((candidate) => check(candidate));
}

export function probeLinuxLandlock(
  hasExecutable?: (candidate: string) => boolean,
): LinuxLandlockProbe {
  if (hasExecutable === undefined && cachedLandlockProbe !== undefined) {
    return cachedLandlockProbe;
  }
  const pythonPath = firstExecutable(PYTHON3_CANDIDATES, hasExecutable);
  if (pythonPath === undefined) {
    const res: LinuxLandlockProbe = {
      ok: false,
      reason: "python3 executable not found at /usr/bin/python3 or /bin/python3",
    };
    if (hasExecutable === undefined) cachedLandlockProbe = res;
    return res;
  }
  if (process.platform !== "linux") {
    return { ok: false, reason: `Linux Landlock is unavailable on platform "${process.platform}"` };
  }
  // Isolated and from `/`: a ctypes.py in the directory omega runs from must not load in the CLI's context.
  const run = spawnSync(pythonPath, [...LINUX_LANDLOCK_PYTHON_FLAGS, "-c", PROBE_SCRIPT], {
    encoding: "utf8",
    timeout: 5_000,
    cwd: "/",
    env: { PATH: "/usr/bin:/bin" },
  });
  const parsed = run.status === 0 ? Number.parseInt((run.stdout ?? "").trim(), 10) : NaN;
  const result: LinuxLandlockProbe =
    Number.isInteger(parsed) && parsed >= 1
      ? { ok: true, abi: parsed, pythonPath }
      : {
          ok: false,
          reason: `Linux Landlock LSM probe failed (${(run.stderr ?? "").trim() || (run.error?.message ?? `exit ${String(run.status)}`)})`,
        };
  if (hasExecutable === undefined) cachedLandlockProbe = result;
  return result;
}

/** The first `python3` found at the usual absolute paths, or `undefined`. */
export function linuxPython3Path(): string | undefined {
  return firstExecutable(PYTHON3_CANDIDATES);
}

export function resetLinuxLandlockProbeForTests(): void {
  cachedLandlockProbe = undefined;
}

export function linuxLandlockRecoveryHint(): string {
  return (
    "Fix: run on Linux kernel >= 5.13 with the Landlock LSM enabled (check `cat /sys/kernel/security/lsm`) and `python3` installed, " +
    "switch to a Docker sandbox (`--sandbox docker`), or set `OMEGA_SHELL_CONFINEMENT=off` to explicitly allow unconfined shell execution."
  );
}

export interface BuildLinuxLandlockCommandInput {
  readonly writableRoots?: readonly string[];
  readonly networkMode?: "full" | "none" | "egress";
  readonly egressProxyPort?: number;
  /** No `socket(AF_UNIX)` for the command (see the module notes): for a command no mount namespace hides the host's Unix sockets from. */
  readonly denyUnixSockets?: boolean;
  readonly pythonPath?: string;
  readonly command: string;
  readonly args: readonly string[];
}

export function buildLinuxLandlockCommand(input: BuildLinuxLandlockCommandInput): {
  readonly command: string;
  readonly args: readonly string[];
} {
  const pythonPath = input.pythonPath ?? firstExecutable(PYTHON3_CANDIDATES) ?? "/usr/bin/python3";
  const rootsJson =
    input.writableRoots === undefined ? "null" : JSON.stringify([...input.writableRoots]);
  const netMode = input.networkMode ?? "full";
  const proxyPort = input.egressProxyPort !== undefined ? String(input.egressProxyPort) : "0";
  return {
    command: pythonPath,
    args: [
      ...LINUX_LANDLOCK_PYTHON_FLAGS,
      "-c",
      LINUX_LANDLOCK_EXEC_SCRIPT,
      rootsJson,
      netMode,
      proxyPort,
      input.denyUnixSockets === true ? "deny-unix" : "-",
      input.command,
      ...input.args,
    ],
  };
}
/** The one line a command that was refused a Unix socket gets on stderr, so its reader knows why and what opens them. */
const UNIX_SOCKETS_BLOCKED_NOTE =
  "omega: Unix sockets are blocked here, because nobody approves these commands and this host cannot hide its own sockets. " +
  "To allow them (docker, ssh-agent and tsx need one), start Omega with OMEGA_SHELL_CONFINEMENT=off; commands can then also write outside the workspace.";
/** A line that says a socket was refused: a denial that names a socket operation, or Python's denial that names no file. */
const REFUSED_SOCKET_LINE =
  /^(?=.*(?:EACCES|permission denied))(?=.*(?:\bsocket\b|\blisten\b|\bconnect|\bdial\b|\bbind\b|\bunix\b|\.sock\b|\btmux)).*$|\[Errno 13\] Permission denied\s*$/imu;
/** The result, with {@link UNIX_SOCKETS_BLOCKED_NOTE} at the end of stderr where its output says a socket was refused. */
export function withUnixSocketsBlockedNote<T extends { readonly stdout: string; readonly stderr: string }>(result: T): T {
  if (!REFUSED_SOCKET_LINE.test(result.stderr) && !REFUSED_SOCKET_LINE.test(result.stdout)) return result;
  return { ...result, stderr: `${result.stderr}${result.stderr === "" || result.stderr.endsWith("\n") ? "" : "\n"}${UNIX_SOCKETS_BLOCKED_NOTE}\n` };
}
