import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type Sandbox, type ToolCall, type ToolDefinition } from "@omega/core";
import { CHAT_DENIED_COMMANDS } from "./sandbox-policy.js"; import { omegaToolCallEnv } from "./tool-call-ancestry.js";
import { loadManagedSettings } from "./managed-settings.js"; import { resolveSurfaceShellConfinement } from "../shell-confinement-flag.js";
import { firstApprovalRequirement, reducedForgeApprovalRequirement, type ForgeToolMembership } from "./unattended-trust-gate.js";
/**
 * Where `omega chat --forge-tools` and `omega code-worker` (whose forge is on unless `--no-forge-tools`, `--minimal`
 * or a directory running REDUCED) run forged tools.
 *
 * By default every forged body, including the plain JavaScript functions the forge writes, is tested and
 * run as a `node` subprocess in a scratch directory, with no inherited environment (only PATH, HOME and
 * the temp-dir variables), so a forged tool cannot read API keys from this process. It runs under the shell
 * confinement the session's commands get (`--confine-shell`, else `OMEGA_SHELL_CONFINEMENT`, else `auto`; a managed
 * setting wins): where the host can confine, a forged body and every process it starts write only inside the scratch
 * directory (and the temp dirs) and cannot read the protected secret paths. `--forge-tools-in-process`
 * keeps plain bodies inside this process, in core's forged `node:vm` context (code generation from strings off). The
 * scratch directory is one per process, shared by every session's forge (script files are content
 * addressed), and removed when the process exits.
 */
export const CHAT_FORGE_IN_PROCESS_FLAG = "--forge-tools-in-process";

export function resolveChatForgeInProcess(args: readonly string[]): boolean {
  return args.includes(CHAT_FORGE_IN_PROCESS_FLAG);
}

let scratchRoot: string | undefined;
let exitHookInstalled = false;

/** This process's forge scratch directory: created on first use, removed by the exit hook. */
function processScratchRoot(): string {
  if (scratchRoot === undefined) {
    scratchRoot = mkdtempSync(path.join(tmpdir(), "omega-chat-forge-"));
    if (!exitHookInstalled) {
      exitHookInstalled = true;
      process.once("exit", removeChatForgeScratchRoot);
    }
  } else if (!existsSync(scratchRoot)) {
    mkdirSync(scratchRoot, { recursive: true });
  }
  return scratchRoot;
}

/** Remove this process's forge scratch directory (the process exit hook; the next forge makes a new one). */
export function removeChatForgeScratchRoot(): void {
  const root = scratchRoot;
  scratchRoot = undefined;
  if (root === undefined) return;
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // best effort: the directory is under the OS temp dir
  }
}

/** The RuntimeToolForge options that put forged bodies in the env-scrubbed sandbox, or none when in-process. */
export function chatForgeSandboxOptions(
  args: readonly string[],
  makeRoot: () => string = processScratchRoot
): { readonly sandbox: Sandbox; readonly pureBodiesInSandbox: true } | Record<string, never> {
  if (resolveChatForgeInProcess(args)) return {};
  const root = makeRoot();
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    // A forged tool's `npm install` keeps its cache in the scratch directory, which confinement lets it write.
    inheritEnv: false,
    env: { ...omegaToolCallEnv("omega chat --forge-tools"), npm_config_cache: path.join(root, ".npm-cache") },
    commandDenylist: [...CHAT_DENIED_COMMANDS],
    confineShell: loadManagedSettings().settings.sandbox?.confineShell ?? resolveSurfaceShellConfinement(args), unattended: true
  });
  return { sandbox, pureBodiesInSandbox: true };
}

/** The one-line startup notice for a TTY session with the forge on. */
export function chatForgeStartupNotice(args: readonly string[]): string {
  return resolveChatForgeInProcess(args)
    ? `⚠️  --forge-tools-in-process: the agent can create and run model-generated tools in THIS process (code generation from strings off; they share its thread and memory). ${CHAT_FORGE_REDUCED_SENTENCE} Use only with trusted models/tasks.\n`
    : `⚠️  --forge-tools: the agent can create and run model-generated tools. They run as node subprocesses without this process's environment, but can still read files and reach the network. ${CHAT_FORGE_REDUCED_SENTENCE} Use only with trusted models/tasks.\n`;
}

/** What `--forge-tools` does in a directory running reduced: the forge's tools ask first. */
export const CHAT_FORGE_REDUCED_SENTENCE =
  "In a directory running reduced, forge_tool, improve_tool and every tool they make ask before they run.";

/**
 * The `approvalRequired` the chat runtime runs: the assembly's posture (`chatApprovalPosture`, approval-gate.ts), then,
 * when `--forge-tools` built a forge, its tools in a REDUCED directory. `forge_tool`, `improve_tool` and every tool the
 * forge adopted declare no network, so the posture cannot see them. Routed here they reach the chat gate, which rates
 * them high and asks, refuses when nobody can answer, and approves them in full-access. Trust is read on
 * every call, so a reduced decision recorded mid-session applies from the next call.
 */
export function chatForgeApprovalRequired(
  approvalRequired: ((tool: ToolDefinition | undefined, call: ToolCall) => string | undefined) | undefined,
  trustAllowsAutoApprovals: (() => boolean) | undefined,
  forge: ForgeToolMembership | undefined
): { readonly approvalRequired?: (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined } {
  if (forge === undefined || trustAllowsAutoApprovals === undefined) return approvalRequired !== undefined ? { approvalRequired } : {};
  return { approvalRequired: firstApprovalRequirement(approvalRequired, reducedForgeApprovalRequirement(trustAllowsAutoApprovals, forge)) };
}
