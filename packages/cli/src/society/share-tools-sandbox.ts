/**
 * Where a fixed-society chat turn that shares tools (`OMEGA_SOCIETY_SHARE_TOOLS=1`, `SocietyChatTurnInput.shareTools`)
 * runs model-written code: each member's tool tests, and each call of a tool a teammate adopted. Both go through the
 * one runner the core capability plane builds from this sandbox (`createSandboxCapabilityRunner`), which runs
 * `node <script>` in it and nothing else. It is not the `--forge-tools` sandbox (`chat/forge-sandbox.ts`), which
 * this module leaves as it is.
 *
 * What the code can reach:
 *
 * - **Reads: its own sandbox directory only, through Node's permission model.** The code runs as
 *   `node --permission --allow-fs-read=<dir> <script>`, the flags the chat forge's own runner uses
 *   (`chat/forged-tools.ts`). Node refuses a read anywhere else with `ERR_ACCESS_DENIED`, and refuses every
 *   file write, child process, worker and native addon. Node documents this model as a seat belt for trusted
 *   code, not a boundary against malicious code.
 * - **On macOS, the kernel too.** The command runs under seatbelt (`/usr/bin/sandbox-exec`) with the profile
 *   `resolveSandboxShellConfinement` builds for {@link SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS}: no program can read
 *   or write those home credential paths (`EPERM`), writes stay in the sandbox and temp directories, and one more
 *   rule, {@link SOCIETY_SHARE_TOOLS_SEATBELT_NETWORK_RULE}, refuses every socket.
 * - **On Linux and Windows, Node's permission model only, not the kernel.** This sandbox applies macOS seatbelt
 *   only; core's Linux Landlock layer confines writes, not reads or network, so it is never claimed here. For
 *   untrusted tool code, run Omega in a container or a VM, or use a Docker sandbox.
 * - **Network: none for shared tools, where the host can refuse it.** macOS: the kernel rule above. Any platform:
 *   a Node that knows `--allow-net` (Node 25 and later) refuses sockets and name lookups under `--permission`, and
 *   the flag is never passed. On Linux or Windows with an older Node the code has network;
 *   {@link SocietyShareToolsConfinement.network} says `on` and a warning says so once. A tool that needs the
 *   network is written by hand and registered as an ordinary tool, not shared.
 * - **Environment:** only PATH, HOME and the temp variables of this process's (`inheritEnv: false`; on Windows also SystemRoot and WINDIR).
 *
 * Fail closed: where neither Node's permission model nor the kernel confines reads (no seatbelt, and the sandbox's `node`
 * has no stable `--permission` flag, older than 22.13 or 23.0 to 23.4, or cannot be asked), nothing runs and the error says why.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  resolveSandboxShellConfinement,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand,
  type SandboxShellConfinement
} from "@omega/core";
import { CHAT_DENIED_COMMANDS, CHAT_HOME_SECRET_DIRS } from "../chat/sandbox-policy.js";

/**
 * The home credential paths the kernel denies to member code on macOS. The first four are chat's own list
 * (`CHAT_HOME_SECRET_DIRS` in `chat/sandbox-policy.ts`, documented in chat/approvals-and-safety.md); the rest are
 * the other credential stores of common tools (netrc, Docker, Kubernetes, git, GitHub CLI, npm, PyPI, Azure CLI).
 */
export const SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS: readonly string[] = [
  ...CHAT_HOME_SECRET_DIRS,
  ".netrc",
  ".docker",
  ".kube",
  ".git-credentials",
  ".config/gh",
  ".npmrc",
  ".pypirc",
  ".azure"
];

/** The seatbelt rule that refuses every socket: inbound, outbound and bind, IP and Unix alike. */
export const SOCIETY_SHARE_TOOLS_SEATBELT_NETWORK_RULE = "(deny network*)";

/** What a share-tools sandbox enforces on this host, as its own `node` reported it. */
export interface SocietyShareToolsConfinement {
  /** The directory the code runs in, and the only one Node's permission model lets it read. */
  readonly root: string;
  /** `macos-seatbelt` when the kernel confines the code; `none` elsewhere, with `kernelReason`. */
  readonly kernel: SandboxShellConfinement["mechanism"];
  readonly kernelReason?: string;
  /** The absolute home credential paths the kernel denies (empty when `kernel` is `none`). */
  readonly protectedHomePaths: readonly string[];
  /** Node's permission model on the sandbox's node, or undefined when it has none or could not be asked. */
  readonly nodePermission?: { readonly version: string; readonly refusesNetwork: boolean };
  /** `sandbox-dir`: only the sandbox directory; `all-but-protected`: everything but `protectedHomePaths`; `unconfined`: nothing runs. */
  readonly reads: "sandbox-dir" | "all-but-protected" | "unconfined";
  readonly network: "off" | "on";
  /** One sentence: what runs, what it can and cannot read, and whether it has network. */
  readonly summary: string;
}

/** A share-tools sandbox: runs only `node <script>`, confined, and says what it enforces. */
export interface SocietyShareToolsSandbox extends Sandbox {
  /** What this sandbox enforces on this host; asks the sandbox's `node` once. */
  confinement(signal?: AbortSignal): Promise<SocietyShareToolsConfinement>;
}

export interface SocietyShareToolsSandboxOptions {
  /** The directory the code runs in. Default: one per process under the OS temp directory, shared by every sandbox built without `root`, removed when the process exits. */
  readonly root?: string;
  /** The home directory whose credential paths the kernel denies. Default: `os.homedir()`. */
  readonly home?: string;
  /** Where the "this host gives the code network" warning goes, once per sink. Default: `process.emitWarning`. */
  readonly warn?: (message: string) => void;
  /** Test seam: the platform the kernel layer is resolved for. Never set in production. */
  readonly platform?: NodeJS.Platform;
  /** Test seam: whether the seatbelt driver exists, as `resolveSandboxShellConfinement` asks. Never set in production. */
  readonly hasExecutable?: (candidate: string) => boolean;
  /** Test seam: `false` leaves Node's permission flags off, to test the kernel layer alone. Never set in production. */
  readonly nodePermission?: boolean;
  /** Test seam: runs each built command (the probe and the code) instead of a LocalSandbox in `root`. Never set in production. */
  readonly spawn?: (command: SandboxRunCommand) => Promise<SandboxCommandResult>;
}

const PROBE = 'const p=process.permission;process.stdout.write(JSON.stringify([process.versions.node,' +
  'process.allowedNodeEnvironmentFlags.has("--allow-net")&&p!==undefined&&p.has("net")===false]))';

// The capability runner's closed Node hardening protocol (forge-sandbox-runtime.ts). Never accept
// arbitrary Node options: an --allow-* or preload flag would change this sandbox's authority.
const NO_CODEGEN = "--disallow-code-generation-from-strings";
const JITLESS_PROBE = "process.stdout.write(typeof WebAssembly + ',' + require('node:vm').runInNewContext('typeof WebAssembly'))";
function confinedNodeArgs(supplied: readonly string[] | undefined): readonly string[] | undefined {
  if (supplied === undefined) return undefined;
  // Hold the validated argv across the asynchronous confinement probe, not a caller-mutable array.
  const args = [...supplied];
  const hardened = args[0] === NO_CODEGEN && (args[1] === "--no-expose-wasm" || args[1] === "--jitless");
  // Node 24+ needs the runner's exact, side-effect-free WebAssembly probe. No other inline code is admitted.
  if (hardened && args[1] === "--jitless" && args.length === 4 && args[2] === "-e" && args[3] === JITLESS_PROBE) return args;
  const script = args.length === (hardened ? 3 : 1) ? args[hardened ? 2 : 0] : undefined;
  return script !== undefined && script.length > 0 && !script.startsWith("-") && !path.isAbsolute(script)
    && !script.split(/[\\/]/).includes("..") ? args : undefined;
}

let processRoot: string | undefined;

/** This process's share-tools directory: created on first use, removed when the process exits. */
function defaultRoot(): string {
  if (processRoot === undefined) {
    processRoot = mkdtempSync(path.join(os.tmpdir(), "omega-society-tools-"));
    process.once("exit", () => {
      try { rmSync(processRoot ?? "", { recursive: true, force: true }); } catch { /* best effort, under the OS temp dir */ }
    });
  }
  mkdirSync(processRoot, { recursive: true });
  return processRoot;
}

const warnedSinks = new WeakSet<(message: string) => void>();
const defaultWarn = (message: string): void => { process.emitWarning(message); };

/** One sentence for a notice or an error: what runs, what it can and cannot read, and whether it has network. */
export function societyShareToolsSummary(confinement: Omit<SocietyShareToolsConfinement, "summary">): string {
  const reads = confinement.reads === "sandbox-dir"
    ? `reads only its sandbox folder${confinement.kernel === "none" ? " (Node's permission model; no kernel confinement on this platform)" : ""}`
    : confinement.reads === "all-but-protected"
      ? `cannot read ${confinement.protectedHomePaths.length} home credential paths (macOS kernel) but can read other files`
      : "is not run: this host can confine neither its reads (no macOS seatbelt) nor its node (no stable --permission flag: Node 22.13+, 23.5+ or 24+)";
  const network = confinement.reads === "unconfined" ? "" : confinement.network === "off" ? ", and has no network" : ", and HAS network (no mechanism on this host turns it off)";
  return `Team members' tool tests and shared tool calls run model-written code as node subprocesses with only PATH, HOME and the temp variables of this process's environment; it ${reads}${network}.`;
}

/**
 * The sandbox `OMEGA_SOCIETY_SHARE_TOOLS` runs member code in (see the module comment for what it can reach).
 * It runs `node <script>` in its directory, also accepting the capability runner's exact no-codegen/no-Wasm
 * arguments and fixed jitless probe. These compose with, never replace, this sandbox's permission/kernel flags.
 * Every other command shape is refused.
 */
export function societyShareToolsSandbox(options: SocietyShareToolsSandboxOptions = {}): SocietyShareToolsSandbox {
  const given = options.root;
  if (given !== undefined) mkdirSync(given, { recursive: true });
  const root = realpathSync(given ?? defaultRoot());
  const home = options.home ?? os.homedir();
  const warn = options.warn ?? defaultWarn;
  const inner = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  let kernel: { readonly plan: SandboxShellConfinement; readonly protectedHomePaths: readonly string[]; readonly profile?: string } | undefined;
  let pending: Promise<SocietyShareToolsConfinement> | undefined;

  const kernelPlan = (): NonNullable<typeof kernel> => {
    if (kernel !== undefined) return kernel;
    const protectedHomePaths = home.trim() === "" ? [] : SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS.map((entry) => path.join(home, entry));
    const platform = options.platform ?? process.platform;
    // Only seatbelt is applied below (Landlock would confine writes only, and Node already refuses every write).
    const plan: SandboxShellConfinement = platform !== "darwin" ? {
      requested: "auto", mechanism: "none", active: false, writableRoots: [], readsConfined: false,
      inactiveReason: `the share-tools sandbox uses kernel confinement on macOS (seatbelt) only, not on platform "${platform}"`
    } : resolveSandboxShellConfinement({
      root,
      mode: "auto",
      protectedPaths: protectedHomePaths,
      commandDenylist: [...CHAT_DENIED_COMMANDS],
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.hasExecutable !== undefined ? { hasExecutable: options.hasExecutable } : {})
    });
    kernel = plan.active && plan.profile !== undefined
      ? { plan, protectedHomePaths, profile: `${plan.profile}\n${SOCIETY_SHARE_TOOLS_SEATBELT_NETWORK_RULE}` }
      : { plan, protectedHomePaths: [] };
    return kernel;
  };
  const permissionArgs = (nodePermission: boolean): string[] => nodePermission ? ["--permission", `--allow-fs-read=${root}`] : [];
  const exec = options.spawn ?? ((command: SandboxRunCommand) => inner.run(command));
  const spawn = (command: SandboxRunCommand, nodeArgs: readonly string[]): Promise<SandboxCommandResult> => {
    const { profile } = kernelPlan();
    return exec(profile !== undefined
      ? { ...command, command: MACOS_SEATBELT_EXECUTABLE, args: ["-p", profile, "node", ...nodeArgs] }
      : { ...command, command: "node", args: [...nodeArgs] });
  };

  const probe = async (signal: AbortSignal | undefined): Promise<SocietyShareToolsConfinement> => {
    const { plan, protectedHomePaths, profile } = kernelPlan();
    // What spawn applies, not what core could offer: only a seatbelt profile confines reads and network.
    const kernelApplied = profile !== undefined;
    let nodePermission: SocietyShareToolsConfinement["nodePermission"];
    if (options.nodePermission !== false) {
      const result = await spawn({ command: "node", timeoutMs: 10_000, ...(signal !== undefined ? { signal } : {}) }, [...permissionArgs(true), "-e", PROBE]);
      if (result.cancelled === true) throw new Error("the share-tools sandbox probe was stopped");
      try {
        const parsed = result.exitCode === 0 ? JSON.parse(result.stdout) as unknown : undefined;
        if (Array.isArray(parsed) && typeof parsed[0] === "string") nodePermission = { version: parsed[0], refusesNetwork: parsed[1] === true };
      } catch { /* no permission model, or a node that cannot be asked */ }
    }
    const reads: SocietyShareToolsConfinement["reads"] = nodePermission !== undefined ? "sandbox-dir" : kernelApplied ? "all-but-protected" : "unconfined";
    const facts = {
      root,
      kernel: kernelApplied ? plan.mechanism : "none" as const,
      ...(plan.inactiveReason !== undefined ? { kernelReason: plan.inactiveReason } : {}),
      protectedHomePaths,
      ...(nodePermission !== undefined ? { nodePermission } : {}),
      reads,
      network: kernelApplied || nodePermission?.refusesNetwork === true ? "off" as const : "on" as const
    };
    return { ...facts, summary: societyShareToolsSummary(facts) };
  };

  const confinement = (signal?: AbortSignal): Promise<SocietyShareToolsConfinement> => {
    if (pending === undefined) {
      const attempt = probe(signal);
      pending = attempt;
      // An answer is kept; a probe that failed or found no permission model is asked again next time.
      void attempt.then((found) => { if (found.nodePermission === undefined && options.nodePermission !== false) pending = undefined; }, () => { pending = undefined; });
    }
    return pending;
  };

  return {
    mode: "local",
    confinement,
    async run(command) {
      const nodeArgs = confinedNodeArgs(command.args);
      if (command.command !== "node" || nodeArgs === undefined) {
        throw new Error(`The share-tools sandbox runs only node <script in its folder>, not: ${[command.command, ...(command.args ?? [])].join(" ").slice(0, 200)}`);
      }
      const found = await confinement(command.signal);
      if (found.reads === "unconfined") {
        throw new Error(`Refused to run a team member's tool code: ${found.summary} (${found.kernelReason ?? "no kernel mechanism"})`);
      }
      if (found.network === "on" && !warnedSinks.has(warn)) {
        warnedSinks.add(warn);
        warn(found.summary);
      }
      return spawn(command, [...permissionArgs(found.nodePermission !== undefined), ...nodeArgs]);
    },
    readFile: (file) => inner.readFile(file),
    writeFile: (file, content) => inner.writeFile(file, content),
    listFiles: (dir) => inner.listFiles(dir)
  };
}
