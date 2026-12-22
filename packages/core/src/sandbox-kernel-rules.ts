/**
 * @module sandbox-kernel-rules
 *
 * WHAT the kernel enforces for a confined {@link LocalSandbox} command, derived from the sandbox
 * policy (`antiLeak.forbiddenPaths`, `commandDenylist`) — never from a hard-coded copy of it.
 * `sandbox-seatbelt-profile.ts` turns these rules into seatbelt text; `sandbox-kernel-receipt.ts`
 * says them in a receipt; this module decides them.
 *
 * - Secret protected paths (`.ssh`, and any unknown or custom entry — the fail-closed default):
 *   contents unreadable, never written, whatever program asks.
 * - Toolchain-config protected paths (`<root>/.env` exactly, the `<root>/secrets` directory): never
 *   written by anything; readable by every program a command starts (vite, vitest, dotenv, `node
 *   --env-file`). The text guard refuses a model tool call, `terminal_exec`/shell line or `!` line
 *   that NAMES them — and only that: a command that reads the tree without naming them (`grep -r .`,
 *   `find -exec`, `tar`, a script or test the model wrote) reads them and can print them into the
 *   transcript, and chat's gate runs such a line unprompted when it rates low; an inline interpreter
 *   the operator approves is one more example. The kernel cannot tell a toolchain loading `.env` from
 *   a model exfiltrating it; that is the owner's accepted trade-off.
 * - History/state protected paths (`.git`, `.omega`): readable, never written.
 * - Read-only paths (`antiLeak.readOnlyPaths`, such as a grading harness): readable and executable,
 *   never written, renamed or deleted, whatever program asks.
 * - Anchors: the workspace root and every other directory that holds a protected path and could
 *   itself be renamed under the write allowance. The kernel matches a rule's path when the file is
 *   touched, so a rule on `<root>/.ssh` says nothing about the same directory once `<root>` has been
 *   renamed to somewhere else in writable space. An anchored directory cannot be renamed or deleted;
 *   everything inside it stays writable.
 * - System-control programs from the denylist (`sudo`, `shutdown`, `reboot`, `mkfs*`): never exec'd.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";

/** How a protected path is enforced by the kernel. */
export type ProtectedPathKernelClass = "secret" | "toolchain-config" | "history-state";

/**
 * Version-control history directories whose contents toolchains must read (`git status`, `git log`,
 * `git diff` read `.git` constantly). The kernel denies writes to them and nothing else.
 */
const VCS_HISTORY_NAMES: ReadonlySet<string> = new Set([".git", ".hg", ".svn", ".jj"]);

/**
 * Protected paths that toolchains READ on their own, at the workspace root only: `.env` — exactly
 * this name; `.env.local`, `.env.production` and every other name stay `secret` — which vite, vitest,
 * Next.js, dotenv and `node --env-file` load at startup and which the standard setup keeps untracked,
 * and the `secrets` directory of mounted service config. A kernel read-deny on them broke `npm test`
 * and `npm run build` in exactly those projects (vitest: `Startup Error: EPERM … open <root>/.env`),
 * and the kernel cannot tell a toolchain loading them from a model exfiltrating them. So the kernel
 * denies writes only; the text guard refuses a command, tool call or `!` line that names them.
 */
const TOOLCHAIN_CONFIG_NAMES: ReadonlySet<string> = new Set([".env", "secrets"]);

/**
 * Classify one `antiLeak.forbiddenPaths` entry. The policy's own contract for a forbidden path is
 * "may not be read, written, executed against", so the fail-closed default is `secret` (`.ssh`,
 * `~/.omega`, `$OMEGA_HOME`, any unknown or custom name).
 * - VCS history directories (`.git`, `.hg`, `.svn`, `.jj`) are `history-state` by last segment.
 * - Project-local relative `.omega` (e.g. `.omega`, `sub/.omega`, never escaping `..`) is
 *   `history-state` (write-denied, readable), whereas an absolute `~/.omega` or `$OMEGA_HOME` vault
 *   path is ALWAYS `secret` (read AND write denied by the kernel) so `auth.json`, `connect.json`,
 *   and HMAC keys cannot be read by spawned processes.
 * - Toolchain config is only the entry that IS `<root>/.env` or `<root>/secrets`: a nested or outside
 *   entry (`apps/web/.env`, `/etc/secrets`) stays secret, and so does an absolute one when no root is
 *   given to compare it with.
 */
export function classifyProtectedPath(entry: string, root?: string): ProtectedPathKernelClass {
  const trimmed = entry.trim();
  const base = path.basename(trimmed).toLowerCase();
  if (VCS_HISTORY_NAMES.has(base)) return "history-state";
  if (base === ".omega") {
    if (!path.isAbsolute(trimmed)) {
      const normalized = path.normalize(trimmed);
      if (!normalized.startsWith("..")) return "history-state";
    }
    return "secret";
  }
  const rel = !path.isAbsolute(trimmed)
    ? path.normalize(trimmed)
    : root !== undefined ? path.relative(canonicalizeForPolicy(root), canonicalizeForPolicy(trimmed)) : undefined;
  const rootLevel = rel?.replace(/[\\/]+$/, "").toLowerCase();
  return rootLevel !== undefined && TOOLCHAIN_CONFIG_NAMES.has(rootLevel) ? "toolchain-config" : "secret";
}

/**
 * System-control programs: when the policy's denylist names one, the kernel refuses to exec it by
 * basename, wherever it lives. `family` also covers `<name>.<fs>` / `<name>_<fs>` (`mkfs.ext4`,
 * `newfs_apfs`).
 */
const SYSTEM_CONTROL_PROGRAMS: Readonly<Record<string, { readonly family?: true }>> = {
  sudo: {}, su: {}, doas: {}, pkexec: {},
  shutdown: {}, reboot: {}, halt: {}, poweroff: {},
  mkfs: { family: true }, newfs: { family: true }
};

/** Whether an exec-denied program also covers `<name>.<fs>` / `<name>_<fs>`. */
export function isSystemControlFamily(program: string): boolean {
  return Object.hasOwn(SYSTEM_CONTROL_PROGRAMS, program) && SYSTEM_CONTROL_PROGRAMS[program]!.family === true;
}

/** Why a denylisted program is left to the text guard. */
const TEXT_GUARD_ONLY_REASONS: Readonly<Record<string, string>> = {
  rm: "builds and package scripts run it (rm -rf dist); writes are confined to the workspace and .git is kernel-protected, so committed work can be restored (untracked or uncommitted files it deletes cannot)",
  dd: "build and test tooling runs it on workspace files; writes are confined to the workspace and scratch space"
};

/** A secret path whose READS the kernel restores while keeping it write-denied, and why. */
export interface ReadableSecret {
  /** Lexical or real path (both spellings appear) whose reads are re-allowed. */
  readonly path: string;
  /** The secret entry this belongs to, as the policy named it, for the receipt. */
  readonly entry: string;
  /** Why reads are restored: git-tracked, or an operator downgrade. */
  readonly reason: "git-tracked" | "operator-downgrade";
}

export interface SandboxKernelRules {
  /** Secret protected paths (lexical and real): contents unreadable, never written. */
  readonly secretPaths: readonly string[];
  /**
   * Secret paths whose CONTENTS are readable after all (reads re-allowed, writes still denied): the
   * files git already tracks — their contents live in `.git/objects`, which stays readable, so
   * denying the working copy protects nothing and only breaks `git diff`/`grep` — and any the
   * operator downgraded on purpose (`kernelReadableProtectedPaths`).
   */
  readonly readableSecrets: readonly ReadableSecret[];
  /**
   * Toolchain-config protected paths (lexical and real) — `<root>/.env`, `<root>/secrets`: never
   * written; readable by every program a command starts. The text guard refuses a command line or
   * file-tool call that names them; one that reads the tree without naming them reads them too.
   */
  readonly toolchainConfigPaths: readonly string[];
  /** History/state protected paths (lexical and real): readable, never written. */
  readonly statePaths: readonly string[];
  /**
   * The policy's `antiLeak.readOnlyPaths` inside the root (lexical and real): readable and executable,
   * never written, renamed or deleted, so a command cannot rewrite the validator it will be graded by.
   */
  readonly readOnlyPaths: readonly string[];
  /**
   * Directories the kernel refuses to rename or delete (lexical and real) — the workspace root and
   * every other ancestor of a protected path that lies inside a writable root — so no protected
   * path can be moved out from under the rules that name it. Their contents stay writable.
   */
  readonly anchoredPaths: readonly string[];
  /** Denylisted system-control programs the kernel refuses to exec, by basename, anywhere on disk. */
  readonly execDeniedPrograms: readonly string[];
  /** Denylisted programs the kernel still runs, and why — the text guard refuses them by name. */
  readonly textGuardOnlyPrograms: readonly { readonly program: string; readonly reason: string }[];
}

export const EMPTY_SANDBOX_KERNEL_RULES: SandboxKernelRules = Object.freeze({
  secretPaths: [],
  readableSecrets: [],
  toolchainConfigPaths: [],
  statePaths: [],
  readOnlyPaths: [],
  anchoredPaths: [],
  execDeniedPrograms: [],
  textGuardOnlyPrograms: []
});

export interface SandboxKernelRulesInput {
  /** The sandbox root; relative protected paths resolve against it, and it always counts as writable. */
  readonly root: string;
  /** The policy's `antiLeak.forbiddenPaths` (relative to the root, or absolute). */
  readonly protectedPaths?: readonly string[];
  /** The policy's `commandDenylist`. */
  readonly commandDenylist?: readonly string[];
  /** The policy's `antiLeak.readOnlyPaths` (relative to the root, or absolute inside it). */
  readonly readOnlyPaths?: readonly string[];
  /**
   * Canonical paths a confined command may write to. Any ancestor of a protected path inside one of
   * them could be renamed away, so it is anchored. The root always counts as writable.
   */
  readonly writableRoots?: readonly string[];
  /**
   * Secret entries the operator has downgraded to write-only: reads restored, writes still denied.
   * The one exit for a workspace whose toolchain must read a secret-class entry (a custom
   * credentials file, say) short of turning confinement off entirely. Entries that are not secret
   * protected paths are ignored — `.env` and `secrets` are toolchain-readable already. An absolute path
   * inside one of `defaultSecretPaths` counts as one, unless another of them lies in it.
   */
  readonly kernelReadableProtectedPaths?: readonly string[];
  /**
   * How to run the `git ls-files` probe that finds tracked secrets. `git` reads the WORKSPACE's own
   * `.git/config`, which the workspace author controls, and a config key such as `core.fsmonitor`
   * runs a program on index read — so this probe is itself a launcher. When confinement is active the
   * caller passes a wrapper that runs it under the kernel profile; the env/arg hardening in
   * {@link gitTrackedUnder} runs regardless. Omitted: run unwrapped (host has no mechanism).
   */
  readonly gitConfine?: (command: string, args: readonly string[]) => { readonly command: string; readonly args: readonly string[] };
  /**
   * Skip the tracked-secret `git ls-files` probe (operator downgrades still apply). Used to derive
   * the BASE rules whose profile the probe itself runs under, without recursing.
   */
  readonly skipTrackedSecretProbe?: boolean;
  /**
   * Absolute secret paths the sandbox adds whatever the policy names (the home directory's credential
   * stores). Denied like a secret protected path and downgradable the same way, but never passed to
   * the tracked-secret `git` probe: a workspace's index must not reopen a user's credentials.
   */
  readonly defaultSecretPaths?: readonly string[];
}

/** Derive the kernel rules from the sandbox policy — never from a hard-coded copy of it. */
export function deriveSandboxKernelRules(input: SandboxKernelRulesInput): SandboxKernelRules {
  input = ownOptionCopy(input, SANDBOX_KERNEL_RULES_INPUT_FIELDS);
  const secret: string[] = [];
  const toolchain: string[] = [];
  const state: string[] = [];
  const secretEntries: string[] = [];
  for (const entry of input.protectedPaths ?? []) {
    if (entry.trim() === "") continue;
    const lexical = path.resolve(input.root, entry);
    // The kernel matches REAL paths (`/private/var/…` for `/var/…`, a symlink's target), so both
    // spellings are emitted; for a path that does not exist yet the real parent is used.
    const spellings = [lexical, canonicalizeForPolicy(lexical)];
    const kernelClass = classifyProtectedPath(entry, input.root);
    if (kernelClass === "secret") {
      secret.push(...spellings);
      secretEntries.push(entry.trim());
    } else if (kernelClass === "toolchain-config") {
      toolchain.push(...spellings);
    } else {
      state.push(...spellings);
    }
  }
  const readOnly: string[] = [];
  for (const entry of input.readOnlyPaths ?? []) {
    if (entry.trim() === "") continue;
    const lexical = path.resolve(input.root, entry);
    // Only paths inside the root: the policy's contract is about the workspace, and everything outside
    // the writable roots is unwritable already.
    const relative = path.relative(path.resolve(input.root), lexical);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    readOnly.push(lexical, canonicalizeForPolicy(lexical));
  }
  // A default store (the home directory's credential stores) is never probed, even when the policy names it
  // too: a workspace rooted at the home directory whose repository tracks `~/.ssh/<file>` (a dotfiles repo)
  // must not get that store reopened by its own index. Compared on canonical paths, and an entry that names a
  // file inside a store, or a parent of one (`.config` over `.config/gcloud`), is exempt as well: git would
  // list the store's files through it.
  const canonical = (target: string): string => canonicalizeForPolicy(path.resolve(target));
  const defaultStores = (input.defaultSecretPaths ?? []).filter((entry) => entry.trim() !== "" && path.isAbsolute(entry)).map((entry) => canonical(entry.trim()));
  const touchesDefaultStore = (entry: string): boolean => {
    const resolved = canonical(path.resolve(input.root, entry));
    return defaultStores.some((store) => isSameOrUnder(resolved, store) || isSameOrUnder(store, resolved));
  };
  const probedEntries = secretEntries.filter((entry) => !touchesDefaultStore(entry));
  for (const entry of input.defaultSecretPaths ?? []) {
    if (entry.trim() === "" || !path.isAbsolute(entry) || secretEntries.includes(entry.trim())) continue;
    secret.push(entry, canonicalizeForPolicy(entry));
    secretEntries.push(entry.trim());
  }
  const readableSecrets = resolveReadableSecrets(input.root, secretEntries, probedEntries, input.kernelReadableProtectedPaths ?? [], {
    ...(input.gitConfine !== undefined ? { confine: input.gitConfine } : {}),
    skipProbe: input.skipTrackedSecretProbe === true,
    defaultStores
  });
  const containers = [
    path.resolve(input.root),
    canonicalizeForPolicy(input.root),
    ...(input.writableRoots ?? [])
  ];
  const anchored = [...secret, ...toolchain, ...state, ...readOnly].flatMap((protectedPath) => writableAncestors(protectedPath, containers));
  const execDenied: string[] = [];
  const textGuardOnly: { program: string; reason: string }[] = [];
  for (const rule of input.commandDenylist ?? []) {
    const program = path.basename(rule.trim()).toLowerCase();
    if (program === "") continue;
    const root = program.endsWith("*") ? program.slice(0, -1) : program;
    const control = Object.hasOwn(SYSTEM_CONTROL_PROGRAMS, root) ? SYSTEM_CONTROL_PROGRAMS[root] : undefined;
    if (control !== undefined && (root === program || control.family === true)) {
      execDenied.push(root);
      continue;
    }
    textGuardOnly.push({
      program: rule.trim(),
      reason: TEXT_GUARD_ONLY_REASONS[program] ?? "not a system-control program; the text guard refuses it by name"
    });
  }
  return {
    secretPaths: dedupeSorted(secret),
    readableSecrets,
    toolchainConfigPaths: dedupeSorted(toolchain),
    statePaths: dedupeSorted(state),
    readOnlyPaths: dedupeSorted(readOnly),
    anchoredPaths: dedupeSorted(anchored),
    execDeniedPrograms: dedupeSorted(execDenied),
    textGuardOnlyPrograms: textGuardOnly
  };
}

/**
 * Which secret paths get their reads restored: the files git already tracks under a secret entry
 * (their contents are in `.git/objects`, which stays readable, so denying the working copy protects
 * nothing and breaks `git diff` and `grep -r`), plus any entry the operator downgraded. Fail
 * closed: git missing, not a repo, or a non-zero exit leaves every secret denied.
 */
interface GitProbeOptions {
  readonly confine?: (command: string, args: readonly string[]) => { readonly command: string; readonly args: readonly string[] };
  readonly skipProbe?: boolean;
  /** Canonical default credential stores: a tracked file never reopens reads inside one. */
  readonly defaultStores?: readonly string[];
}

function resolveReadableSecrets(
  root: string,
  secretEntries: readonly string[],
  probedEntries: readonly string[],
  operatorDowngrades: readonly string[],
  probe: GitProbeOptions
): ReadableSecret[] {
  const result: ReadableSecret[] = [];
  const realRoot = canonicalizeForPolicy(root);
  const add = (target: string, entry: string, reason: ReadableSecret["reason"]): void => {
    const lexical = path.resolve(root, target);
    const real = canonicalizeForPolicy(lexical);
    const relative = path.relative(path.resolve(root), lexical);
    // Inside the root, a real path that differs from the plain spelling runs through a link the workspace
    // controls, and the kernel would reopen wherever it points: that entry stays denied.
    if (relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && real !== path.join(realRoot, relative)) return;
    result.push({ path: lexical, entry, reason }, { path: real, entry, reason });
  };
  // Operator downgrades: only entries that are actually secret protected paths, or lie inside a default store, whole subtree.
  const secretSet = new Set(secretEntries);
  const insideDefaultStore = (entry: string): boolean => {
    if (!path.isAbsolute(entry)) return false;
    const real = canonicalizeForPolicy(path.resolve(entry));
    const stores = probe.defaultStores ?? [];
    return stores.some((store) => real !== store && isSameOrUnder(real, store)) && !stores.some((store) => isSameOrUnder(store, real));
  };
  for (const raw of operatorDowngrades) {
    const entry = raw.trim();
    if (entry !== "" && (secretSet.has(entry) || insideDefaultStore(entry))) add(entry, entry, "operator-downgrade");
  }
  // Git-tracked files under the secret entries.
  if (probe.skipProbe !== true) {
    for (const tracked of gitTrackedUnder(root, probedEntries, probe.confine)) {
      // Only a plain file, as git records it and as it sits on disk: a tracked symlink or submodule (or a
      // working copy swapped for one) would reopen reads on whatever it points at.
      const onDisk = lstatOrUndefined(path.resolve(root, tracked.file));
      if (onDisk?.isFile() !== true) continue;
      if ((probe.defaultStores ?? []).some((store) => isSameOrUnder(canonicalizeForPolicy(path.resolve(root, tracked.file)), store))) continue;
      add(tracked.file, tracked.entry, "git-tracked");
    }
  }
  return result;
}

/**
 * The files git tracks under each secret entry, paired with the entry they fall under, as
 * root-relative paths. Empty (fail closed) when there is no repo or git cannot answer.
 *
 * This is itself a launcher: `git` reads the workspace's own `.git/config`, which the workspace
 * author controls, and a key such as `core.fsmonitor`/`core.pager` runs a program on an index read.
 * So the probe is hardened on TWO layers, matching the rest of the sandbox: the environment carries
 * no real HOME or user/global/system git config (only PATH), the command line pins the exec-capable
 * keys off (`-c core.fsmonitor=false -c core.pager=cat -c protocol.ext.allow=never`,
 * `--no-optional-locks`), and — when confinement is active — `confine` runs the whole thing under the
 * kernel profile so any launcher that still slips is contained like every other spawned command.
 */
function gitTrackedUnder(
  root: string,
  secretEntries: readonly string[],
  confine: GitProbeOptions["confine"]
): { file: string; entry: string }[] {
  if (secretEntries.length === 0 || !existsSync(path.join(root, ".git"))) return [];
  const specs = secretEntries
    .map((entry) => ({ entry, rel: path.relative(root, path.resolve(root, entry)) }))
    .filter(({ rel }) => rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel));
  if (specs.length === 0) return [];
  const args = [
    "-C", root,
    "-c", "core.fsmonitor=false",
    "-c", "core.pager=cat",
    "-c", "protocol.ext.allow=never",
    "--no-optional-locks",
    "ls-files", "-z", "--stage", "--", ...specs.map((s) => s.rel)
  ];
  const wrapped = confine !== undefined ? confine("git", args) : { command: "git", args };
  const result = spawnSync(wrapped.command, [...wrapped.args], {
    encoding: "utf8",
    timeout: 5_000,
    // No real HOME/config: an env-set fsmonitor/askpass cannot inject a launcher either.
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0"
    }
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return [];
  const matchEntry = (rel: string): string | undefined =>
    specs.find(({ rel: spec }) => rel === spec || rel.startsWith(`${spec}/`))?.entry;
  const tracked: { file: string; entry: string }[] = [];
  for (const record of result.stdout.split("\0")) {
    // `<mode> <object> <stage>\t<path>`: only regular files (100644/100755), never a link (120000) or a submodule (160000).
    const match = /^(100644|100755) [0-9a-f]+ \d\t(.+)$/su.exec(record);
    if (match === null) continue;
    const rel = match[2]!;
    const entry = matchEntry(rel);
    if (entry !== undefined) tracked.push({ file: rel, entry });
  }
  return tracked;
}

function lstatOrUndefined(target: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(target);
  } catch {
    return undefined;
  }
}

/** `candidate` is `parent` or inside it, compared without case where the file system usually folds it. */
function isSameOrUnder(candidate: string, parent: string): boolean {
  const fold = process.platform === "darwin" || process.platform === "win32" ? (value: string) => value.toLowerCase() : (value: string) => value;
  const [child, base] = [fold(candidate), fold(parent)];
  return child === base || child.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

/**
 * Every ancestor directory of `protectedPath` that lies inside (or is) one of `containers` — the
 * directories a confined command could otherwise rename, taking the protected path with them.
 * Ancestors outside every writable root need nothing: the blanket write deny already covers them.
 */
function writableAncestors(protectedPath: string, containers: readonly string[]): string[] {
  const inside = (candidate: string): boolean =>
    containers.some((container) => candidate === container || candidate.startsWith(container.endsWith(path.sep) ? container : `${container}${path.sep}`));
  const anchors: string[] = [];
  let current = path.dirname(protectedPath);
  while (true) {
    if (inside(current)) anchors.push(current);
    const parent = path.dirname(current);
    if (parent === current) return anchors;
    current = parent;
  }
}

/** Every path the rules name, for the "can this be expressed in a profile" check. */
export function kernelRulePaths(rules: SandboxKernelRules): readonly string[] {
  return [
    ...rules.secretPaths,
    ...rules.readableSecrets.map((entry) => entry.path),
    ...rules.toolchainConfigPaths,
    ...rules.statePaths,
    ...rules.readOnlyPaths,
    ...rules.anchoredPaths
  ];
}

/**
 * Canonicalize a path for a kernel policy. Kernel policies match REAL paths, so `/tmp/ws` must
 * become `/private/tmp/ws` on macOS or every write into the root would be denied. Resolves the
 * deepest existing ancestor and re-appends the missing suffix, so a not-yet-created root still
 * yields the path the kernel will see once it exists.
 */
export function canonicalizeForPolicy(target: string): string {
  let current = path.resolve(target);
  const missing: string[] = [];
  while (true) {
    try {
      return path.resolve(realpathSync(current), ...missing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(target);
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * A path is safe to embed in a seatbelt profile only if it is absolute and free of characters that
 * would terminate or reinterpret the profile's string literal. Anything else fails closed: the
 * confinement is reported inactive rather than emitted as a profile we cannot reason about.
 */
export function isPolicySafePath(candidate: string): boolean {
  if (!path.isAbsolute(candidate)) return false;
  // Every control character (C0, DEL, C1) and the Unicode line/paragraph separators, besides the quote and the backslash.
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f-\u009f\u2028\u2029"\\]/.test(candidate);
}

function dedupeSorted(entries: readonly string[]): string[] {
  return [...new Set(entries)].sort();
}

/**
 * Every field of {@link SandboxKernelRulesInput}. The rules read each as the sandbox policy set it, never one only
 * `Object.prototype` holds (PPOLL-SANDBOX: an inherited `kernelReadableProtectedPaths` would make a protected secret
 * readable to a confined command).
 */
const SANDBOX_KERNEL_RULES_INPUT_FIELDS = [
  "root", "protectedPaths", "commandDenylist", "readOnlyPaths", "writableRoots", "kernelReadableProtectedPaths", "gitConfine",
  "skipTrackedSecretProbe", "defaultSecretPaths"
] as const satisfies readonly (keyof SandboxKernelRulesInput)[];
const kernelRulesInputFieldsComplete: EveryField<SandboxKernelRulesInput, typeof SANDBOX_KERNEL_RULES_INPUT_FIELDS> = true;
void kernelRulesInputFieldsComplete;

// PPOLL-SANDBOX: imports are hoisted; they sit here so the change leaves every earlier line where it was.
import { ownOptionCopy, type EveryField } from "./sandbox-request.js";
