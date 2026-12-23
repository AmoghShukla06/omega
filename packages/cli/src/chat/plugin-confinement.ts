/**
 * Who may start a plugin's server without limits: the user, for one plugin at one approved state.
 *
 * A plugin's stdio server runs in the local sandbox. Two things can stand in the way: this computer cannot start one that
 * holds it, which a short trial start finds out, or the plugin's manifest asks to run without one (`"confine": false`). A
 * manifest is the plugin author's text, so it can only ask. Interactive chat puts the question once, No by default; a run with
 * nobody to ask never asks and does not start the server. The answer is kept in the plugin's registry record together with the
 * folder, the fingerprint and the manifest digest it was given for, so a plugin that changed or moved is asked about again.
 * Managed `sandbox.confineMcp`
 * keeps every plugin server confined and asks nothing.
 */
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  homeCredentialStoreHolding,
  LocalSandbox,
  upsertOmegaPlugin,
  type InstalledOmegaPlugin,
  type SandboxEgressDecision,
} from "@omega/core";
import { connectBaseHomeDir, connectHomeDir } from "../connect/store.js";
import { maskForDisplay } from "../environment-variable-name.js";
import { pluginRegistryPath, updatePluginRegistry } from "../plugin-store.js";
import type { ChatMcpServerConfig, PluginFolder } from "./config.js";
import { printableName } from "./directory-trust-preview.js";
import { loadManagedSettings } from "./managed-settings.js";

export type PluginUnconfinedAnswer = "allowed" | "refused";
/** Puts the question to the person at this chat; `undefined` when it was not answered (Esc, end of input). */
export type AskPluginUnconfined = (question: string) => Promise<boolean | undefined>;
type PluginSandboxConfig = NonNullable<ChatMcpServerConfig["pluginSandbox"]>;
/** Why a server would have to run without limits: its manifest asks for that, or this computer has no sandbox for it. */
export type PluginUnconfinedReason = NonNullable<PluginSandboxConfig["unconfined"]>["reason"];

/** Answers given in this process, for a session-only plugin directory and for a registry that could not be written. */
const sessionAnswers = new Map<string, PluginUnconfinedAnswer>();
const answerKey = (
  pluginId: string,
  folder: string,
  fingerprint: string,
  env: NodeJS.ProcessEnv,
): string => [pluginRegistryPath(env), pluginId, folder, fingerprint].join("\0");

/** The real folder of a plugin and what is there now, or the folder as given when it cannot be read. */
export function pluginFolder(root: string): PluginFolder {
  try {
    const folder = realpathSync(root);
    const found = lstatSync(folder, { bigint: true });
    return { folder, identity: `${found.dev}:${found.ino}` };
  } catch {
    return { folder: path.resolve(root) };
  }
}

/** The answer that holds for exactly this plugin state: another folder, fingerprint or manifest digest has none. */
export function pluginUnconfinedAnswer(
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
): PluginUnconfinedAnswer | undefined {
  const recorded = plugin.unconfined;
  const { folder } = pluginFolder(plugin.root);
  if (
    recorded !== undefined &&
    recorded.folder === folder &&
    recorded.fingerprint === plugin.integrity.fingerprint &&
    recorded.manifestSha256 === plugin.integrity.manifestSha256
  ) {
    return recorded.allowed ? "allowed" : "refused";
  }
  return sessionAnswers.get(answerKey(plugin.id, folder, plugin.integrity.fingerprint, env));
}

/** `plugin` with this answer recorded for the state it is in now, or with no answer. */
export function withPluginUnconfinedAnswer(
  plugin: InstalledOmegaPlugin,
  allowed: boolean | undefined,
  now: string,
): InstalledOmegaPlugin {
  const { unconfined: _previous, ...rest } = plugin;
  return allowed === undefined
    ? rest
    : {
        ...rest,
        unconfined: {
          allowed,
          folder: pluginFolder(plugin.root).folder,
          fingerprint: plugin.integrity.fingerprint,
          manifestSha256: plugin.integrity.manifestSha256,
          answeredAt: now,
        },
      };
}

async function rememberAnswer(
  pluginId: string,
  folder: string,
  fingerprint: string,
  allowed: boolean,
  sessionOnly: boolean,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const forThisSession = (): void =>
    void sessionAnswers.set(
      answerKey(pluginId, folder, fingerprint, env),
      allowed ? "allowed" : "refused",
    );
  if (sessionOnly) return forThisSession();
  try {
    const recorded = await updatePluginRegistry(env, (registry) => {
      const plugin = registry.plugins.find(
        (entry) =>
          entry.id === pluginId &&
          entry.integrity.fingerprint === fingerprint &&
          pluginFolder(entry.root).folder === folder,
      );
      return plugin === undefined
        ? { result: false }
        : {
            registry: upsertOmegaPlugin(
              registry,
              withPluginUnconfinedAnswer(plugin, allowed, new Date().toISOString()),
            ),
            result: true,
          };
    });
    if (!recorded) forThisSession();
  } catch {
    // The next chat asks again.
    forThisSession();
  }
}

export function managedPluginConfinement(env: NodeJS.ProcessEnv): boolean {
  return loadManagedSettings(env).settings.sandbox?.confineMcp === true;
}

/** Only the folder whose files were compared: with another one in its place the sandbox does not start. */
const readableFolder = ({ folder, identity }: PluginFolder) => ({
  kernelReadableProtectedPaths: [folder],
  ...(identity !== undefined ? { kernelReadableProtectedIdentities: { [folder]: identity } } : {}),
});

/**
 * Where a server without limits runs: its own folder, where no confined server can write, or a new empty one when that cannot be
 * made. Never a shared one such as /tmp: `npx` and others run what they find in the folder they start in.
 */
export function folderWithoutLimits(config: PluginSandboxConfig): {
  readonly cwd: string;
  readonly dispose?: () => void;
} {
  if (pluginStateFolderProblem(config.rootWithoutLimits) === undefined)
    return { cwd: config.rootWithoutLimits };
  const cwd = mkdtempSync(path.join(tmpdir(), "omega-plugin-"));
  return { cwd, dispose: () => rmSync(cwd, { recursive: true, force: true }) };
}

/** The sandbox a confined plugin server runs in. */
export function pluginServerSandbox(
  config: PluginSandboxConfig,
  onEgress?: (decision: SandboxEgressDecision) => void,
): LocalSandbox {
  return new LocalSandbox({
    mode: "local",
    root: config.root,
    confineShell: "required",
    network: config.network.length > 0 ? "egress" : "none",
    ...(config.network.length > 0 ? { egressAllowlist: config.network } : {}),
    ...(onEgress !== undefined ? { egressDecisionSink: onEgress } : {}),
    // The Omega home is hidden from the server. A plugin that lies in it keeps its own folder, to read.
    ...(config.pluginRoot !== undefined && liesInOmegaHome(config.pluginRoot)
      ? readableFolder(config.pluginFolder ?? pluginFolder(config.pluginRoot))
      : {}),
  });
}

const holds = (outer: string, inner: string): boolean => {
  const relative = path.relative(outer, inner);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};
const realPath = (folder: string): string => {
  try {
    return realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
};
const liesInOmegaHome = (folder: string): boolean =>
  homeCredentialStoreHolding(folder) === ".omega";
/**
 * Whether the sandbox can show a plugin its own folder and nothing else of the Omega home: the folder is a real one in
 * that home, reached through no link there, and is no profile's home, the active one or another, nor holds one.
 */
function omegaHomeFolderIsOnlyThePlugin(folder: string, env: NodeJS.ProcessEnv): boolean {
  const base = connectBaseHomeDir(env);
  const profiles = realPath(path.join(base, "profiles"));
  const real = realPath(folder);
  const lexical = path.resolve(folder);
  const linked = holds(path.resolve(base), lexical)
    ? real !== path.join(realPath(base), path.relative(path.resolve(base), lexical))
    : !liesInOmegaHome(real);
  return (
    !linked &&
    path.dirname(real) !== profiles &&
    ![realPath(connectHomeDir(env)), realPath(base), profiles].some((home) => holds(real, home))
  );
}
/** The sandbox's own words for "no sandbox here": the text around them says that already, and how to get one. */
const NO_SANDBOX_HERE =
  /Sandbox shell confinement is required but unavailable|cannot be enforced for a local command on this host/u;

/** Make the folder a plugin's server writes to. Returns why it cannot be used, or `undefined` when it can. */
function pluginStateFolderProblem(root: string): string | undefined {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    accessSync(root, constants.W_OK | constants.X_OK);
    return undefined;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "unknown error";
    return `the folder for its data, ${maskForDisplay(root)}, cannot be made or written (${code})`;
  }
}
/**
 * Why the sandbox cannot run this server, for a reason that concerns only this server. The sandbox hides the private
 * folders of the user's home, Omega's own among them, so the folder a server runs in may not lie inside one: the
 * private folder would have to stay readable. Neither may the plugin itself, except in the Omega home, where the sandbox
 * shows it its own folder, to read, and nothing else.
 */
function confinedPluginServerProblem(
  config: PluginSandboxConfig,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const folder = pluginStateFolderProblem(config.root);
  if (folder !== undefined) return folder;
  if (homeCredentialStoreHolding(config.root) !== undefined)
    return `the folder for its data, ${maskForDisplay(config.root)}, lies inside a private folder that plugins may not read`;
  if (config.pluginRoot === undefined) return undefined;
  const readable = liesInOmegaHome(config.pluginRoot)
    ? omegaHomeFolderIsOnlyThePlugin(config.pluginRoot, env)
    : homeCredentialStoreHolding(config.pluginRoot) === undefined;
  return !readable
    ? "the plugin lies inside a private folder that plugins may not read; move it to another folder and run omega plugins add there"
    : undefined;
}
/** The note for a server that must not start from its folder, or has to run in the sandbox and cannot. */
export function confinedServerRefusal(
  server: ChatMcpServerConfig,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const config = server.pluginSandbox;
  if (config === undefined) return undefined;
  const withoutLimits = config.unconfined?.allowed === true && !managedPluginConfinement(env);
  const problem =
    pluginFolderProblem(config) ??
    (withoutLimits ? undefined : confinedPluginServerProblem(config, env));
  return problem === undefined
    ? undefined
    : `Plugin ${shownPlugin(server)}: MCP server '${maskForDisplay(server.name)}' was not started, because ${problem}.`;
}
/** Long enough for a busy computer. A trial that hangs says nothing about the sandbox, so the server is then left to its own start. */
const TRIAL_START_MS = 15_000;
const SETUP_FAILURE = /^omega sandbox mount namespace: (.+)$/mu;

/**
 * Start a program that does nothing in the very sandbox the server would get. Returns why that failed, "" for a computer
 * without a sandbox, or `undefined` when it worked. Only a real start shows it: looking at the command mounts nothing.
 */
async function trialStartProblem(config: PluginSandboxConfig): Promise<string | undefined> {
  const sandbox = pluginServerSandbox(config);
  try {
    const child = await sandbox.spawn({ command: "/bin/sh", args: ["-c", ":"] });
    return await new Promise<string | undefined>((resolve) => {
      let said = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(undefined);
      }, TRIAL_START_MS);
      const settle = (problem: string | undefined): void => {
        clearTimeout(timer);
        resolve(problem);
      };
      child.stdin.on("error", () => undefined);
      child.stdin.end();
      child.stdout.resume();
      child.stderr.on("data", (chunk: Buffer) => {
        if (said.length < 4_096) said += chunk.toString("utf8");
      });
      child.once("error", () => settle(undefined));
      child.once("close", (code) =>
        settle(
          code === 125 ? (SETUP_FAILURE.exec(said)?.[1] ?? "its sandbox did not start") : undefined,
        ),
      );
    });
  } catch (error) {
    const refusal = error instanceof Error ? error.message : String(error);
    return NO_SANDBOX_HERE.test(refusal) ? "" : refusal;
  } finally {
    await sandbox.dispose();
  }
}

/** Why this server cannot be confined: "" for a computer without a sandbox, `undefined` when it can be. Never throws. */
async function cannotConfine(
  config: PluginSandboxConfig,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const problem =
    confinedPluginServerProblem(config, env) ??
    (await trialStartProblem(config).catch(() => undefined));
  // Not the computer's fault, and no reason to drop the limits: the start itself refuses it.
  if (pluginFolderProblem(config) !== undefined) return undefined;
  return problem === undefined || problem === ""
    ? problem
    : printableName(maskForDisplay(problem)).replace(/[.\s]+$/u, "");
}

/** One trial start for each plugin and kind of network: its servers get the same sandbox, each with a folder of its own. */
async function hostProblems(
  servers: readonly ChatMcpServerConfig[],
  env: NodeJS.ProcessEnv,
): Promise<(server: ChatMcpServerConfig) => string | undefined> {
  const keyOf = (server: ChatMcpServerConfig): string =>
    JSON.stringify([
      server.pluginSandbox?.pluginFolder?.folder ?? server.name,
      (server.pluginSandbox?.network.length ?? 0) > 0,
    ]);
  const first = new Map<string, PluginSandboxConfig>();
  for (const server of servers)
    if (server.pluginSandbox !== undefined && !first.has(keyOf(server)))
      first.set(keyOf(server), server.pluginSandbox);
  const found = new Map(
    await Promise.all(
      [...first].map(async ([key, config]) => [key, await cannotConfine(config, env)] as const),
    ),
  );
  return (server) => found.get(keyOf(server));
}

/** Why a server must not start from its plugin's folder any more, or `undefined`. */
function pluginFolderProblem(config: PluginSandboxConfig): string | undefined {
  const checked = config.pluginFolder;
  if (checked === undefined || config.pluginRoot === undefined) return undefined;
  const now = pluginFolder(config.pluginRoot);
  return now.folder === checked.folder && now.identity === checked.identity
    ? undefined
    : "its folder is not the one whose files were compared; start the chat again, or run omega plugins add there";
}

const shownPlugin = (server: ChatMcpServerConfig): string =>
  maskForDisplay(server.pluginId ?? server.name);
const CANNOT_LIMIT = (plugin: string, cause?: string): string =>
  `this computer cannot limit what ${plugin}'s server may touch${cause === undefined ? "" : `: ${cause}`}`;
const ASKS_FOR_NO_LIMITS = (plugin: string): string =>
  `${plugin} asks to run its server without limits`;
const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** The question interactive chat puts, once per plugin. */
export function pluginUnconfinedQuestion(
  server: ChatMcpServerConfig,
  reason: PluginUnconfinedReason,
  cause?: string,
): string {
  const plugin = shownPlugin(server);
  const what =
    reason === "manifest"
      ? `${ASKS_FOR_NO_LIMITS(plugin)}.`
      : sentence(`${CANNOT_LIMIT(plugin, cause)}.`);
  return `${what} Without limits it can read and change every file you can, start programs and use the network.\nStart it without limits? [y/N] `;
}

/** Why a server was not started, how to give this computer the limits, and the setting that allows it without them. One short line after a remembered No. */
export function pluginNotStartedLine(
  server: ChatMcpServerConfig,
  reason: PluginUnconfinedReason,
  managed = false,
): string {
  const plugin = shownPlugin(server);
  if (!managed && server.pluginSandbox?.unconfined?.remembered === true)
    return `${plugin}: server not started, you said No. To change it: omega plugins enable ${plugin} --unconfined`;
  const network = server.pluginSandbox?.network.length ?? 0;
  const cause = server.pluginSandbox?.unconfined?.cause;
  const limits =
    reason === "manifest" || cause !== undefined
      ? ""
      : process.platform === "linux"
        ? ` To limit it, Linux needs python3${network > 0 ? ", the ip command (iproute2)" : ""} and unprivileged user namespaces (on Ubuntu: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0); omega doctor sandbox lists every fix.`
        : process.platform === "win32"
          ? " Omega has no sandbox for it on Windows; it has one on macOS and Linux, WSL2 included."
          : "";
  const allow =
    server.pluginSandbox?.sessionOnly === true
      ? `install the plugin with omega plugins add <dir>, then run: omega plugins enable ${plugin} --unconfined`
      : `omega plugins enable ${plugin} --unconfined`;
  const without = managed
    ? "Managed policy keeps plugin servers confined, so it cannot run here until then."
    : `To allow it without limits, with your full access: ${allow}`;
  return `Plugin ${plugin}: MCP server '${maskForDisplay(server.name)}' was not started, because ${reason === "manifest" ? ASKS_FOR_NO_LIMITS(plugin) : CANNOT_LIMIT(plugin, cause)}.${limits} ${without}`;
}

/** `y`/`yes` allows; `n`, `no` and an empty line refuse; `undefined` for any other text, which is asked again. */
export function parseUnconfinedAnswer(line: string): boolean | undefined {
  const answer = line.trim().toLowerCase();
  if (answer === "y" || answer === "yes") return true;
  return answer === "" || answer === "n" || answer === "no" ? false : undefined;
}

/** Ask on one line-reading surface until the answer is a yes or a no; end of input or a cancel answers nothing. */
export async function readUnconfinedAnswer(
  question: string,
  readLine: (question: string) => Promise<string | undefined>,
): Promise<boolean | undefined> {
  for (let text = question; ; text = `Answer y or n. ${question}`) {
    const line = await readLine(text);
    if (line === undefined) return undefined;
    const answer = parseUnconfinedAnswer(line);
    if (answer !== undefined) return answer;
  }
}

/**
 * Decide, before anything is spawned, how each plugin server may run: confined (the default), without limits because
 * the user said so, or not at all. `ask` is given only by a chat with a person at it. One question covers every server
 * of a plugin.
 */
export async function settlePluginConfinement<T extends ChatMcpServerConfig>(
  servers: readonly T[],
  env: NodeJS.ProcessEnv,
  ask?: AskPluginUnconfined,
): Promise<readonly T[]> {
  if (!servers.some((server) => server.pluginSandbox !== undefined)) return servers;
  const managed = managedPluginConfinement(env);
  const answers = new Map<string, PluginUnconfinedAnswer | undefined>();
  const problemOf = await hostProblems(
    servers.filter(
      (server) => server.enabled !== false && (managed || server.pluginSandbox?.confine === true),
    ),
    env,
  );
  const settled: T[] = [];
  for (const server of servers) {
    const config = server.pluginSandbox;
    if (config === undefined || server.enabled === false) {
      settled.push(server);
      continue;
    }
    const problem = problemOf(server);
    const reason: PluginUnconfinedReason | undefined =
      !config.confine && !managed ? "manifest" : problem !== undefined ? "host" : undefined;
    const cause = reason === "host" && problem !== "" ? problem : undefined;
    if (reason === undefined) {
      settled.push(server);
      continue;
    }
    const key = JSON.stringify([server.pluginId, config.pluginFolder?.folder, config.fingerprint]);
    let answer = managed ? ("refused" as const) : (config.answer ?? answers.get(key));
    if (answer === undefined && ask !== undefined && !answers.has(key)) {
      const allowed = await ask(pluginUnconfinedQuestion(server, reason, cause)).catch(
        () => undefined,
      );
      answer = allowed === undefined ? undefined : allowed ? "allowed" : "refused";
      if (
        allowed !== undefined &&
        server.pluginId !== undefined &&
        config.pluginFolder !== undefined &&
        config.fingerprint !== undefined
      ) {
        await rememberAnswer(
          server.pluginId,
          config.pluginFolder.folder,
          config.fingerprint,
          allowed,
          config.sessionOnly === true,
          env,
        );
      }
    }
    answers.set(key, answer);
    const remembered = !managed && config.answer === "refused" && config.sessionOnly !== true;
    settled.push({
      ...server,
      pluginSandbox: {
        ...config,
        unconfined: {
          reason,
          ...(cause !== undefined ? { cause } : {}),
          allowed: answer === "allowed",
          ...(remembered ? { remembered } : {}),
        },
      },
    });
  }
  return settled;
}

export interface PluginServerOutlook {
  /** What the next chat does with the server when nobody answers a question. */
  readonly runs: "confined" | "without-limits" | "not-started";
  readonly reason?: PluginUnconfinedReason;
  readonly cause?: string;
  /** Managed policy keeps it confined, so no answer changes this. */
  readonly managed: boolean;
}

/** How a plugin's servers would run now, from the same trial start a chat makes. Leaves no folder behind that was not there. */
export async function pluginServerOutlooks(
  servers: readonly ChatMcpServerConfig[],
  env: NodeJS.ProcessEnv,
): Promise<readonly PluginServerOutlook[]> {
  const made: { readonly first: string; readonly last: string }[] = [];
  for (const { pluginSandbox } of servers) {
    if (pluginSandbox === undefined) continue;
    try {
      const first = mkdirSync(pluginSandbox.root, { recursive: true, mode: 0o700 });
      if (first !== undefined) made.push({ first, last: pluginSandbox.root });
    } catch {
      // The trial says so.
    }
  }
  try {
    const managed = managedPluginConfinement(env);
    return (await settlePluginConfinement(servers, env)).map(({ pluginSandbox }) => {
      const { reason, cause, allowed } = pluginSandbox?.unconfined ?? {};
      return {
        runs:
          reason === undefined ? "confined" : allowed === true ? "without-limits" : "not-started",
        ...(reason !== undefined ? { reason } : {}),
        ...(cause !== undefined ? { cause } : {}),
        managed,
      };
    });
  } finally {
    for (const { first, last } of made.reverse()) removeEmptyFolders(first, last);
  }
}

/** From the inside out, and only what is empty: a chat may have started a server there meanwhile. */
function removeEmptyFolders(first: string, last: string): void {
  try {
    for (let folder = last; holds(first, folder); folder = path.dirname(folder)) rmdirSync(folder);
  } catch {
    // Not empty, or gone already.
  }
}
