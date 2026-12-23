/**
 * Sends a call to the approval gate when a managed or permission-profile rule may stop it, whatever the
 * tool's own policy says. The gate decides those rules, but the runtime opens it only for a call that
 * something requires approval for, and a read tool (`file_read`, `grep`, a trusted MCP server's read)
 * declares that it never asks.
 */
import {
  builtInToolCallName,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { loadManagedSettings } from "./managed-settings.js";
import {
  managedArgumentMentions,
  managedPathArguments,
  managedToolPolicyMayStop,
  type ManagedToolPolicyContext,
} from "./managed-tool-policy.js";
import { memberCopyRoot } from "./member-copy-root.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { commandLineFromArgs, stringField } from "./utils.js";

/** The arguments of Omega's own search tools that hold the text to look for, never a path. */
const SEARCH_TEXT: Readonly<Record<string, string>> = { grep: "pattern", file_search: "query" };

/**
 * What the policy rules read of one call: its command line and the paths its arguments name. A society
 * member's call is read where its tools work, in its own copy, and the rules hold there and in the workspace.
 */
export function managedPolicyCall(
  call: Pick<ToolApprovalRequest, "toolName" | "arguments" | "annotations">,
  workspaceRoot: string,
  sharedRoot?: string,
): { readonly commandLine: string; readonly context: ManagedToolPolicyContext } {
  const { arguments: args } = call;
  const own = builtInToolCallName(call);
  const text = own === undefined || !Object.hasOwn(SEARCH_TEXT, own) ? undefined : SEARCH_TEXT[own];
  const cwd = stringField(args, "cwd");
  const stdin = stringField(args, "stdin");
  const copy = memberCopyRoot();
  const sharedRoots = [copy === undefined ? undefined : workspaceRoot, sharedRoot].filter(
    (root) => root !== undefined,
  );
  return {
    commandLine: commandLineFromArgs(args),
    context: {
      workspaceRoot: copy ?? workspaceRoot,
      ...(sharedRoots.length > 0 ? { sharedRoots } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      paths: managedPathArguments(args),
      mentions: managedArgumentMentions(
        text === undefined
          ? args
          : Object.fromEntries(Object.entries(args).filter(([key]) => key !== text)),
      ),
      ...(stdin !== undefined ? { stdin } : {}),
    },
  };
}

export interface ManagedPolicyRequirementOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly workspaceRoot?: string;
  /** The session's workspace, when the call runs in a lane's own checkout. */
  readonly sharedRoot?: string;
  /** The permission profile in use, whose rules hold beside the managed ones. */
  readonly getPermissionProfile?: (() => PermissionProfile | undefined) | undefined;
}

/** The runtime's `approvalRequired` for managed and profile `tools.deny` and `tools.ask` rules. */
export function managedPolicyApprovalRequirement(
  options: ManagedPolicyRequirementOptions = {},
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (tool, call) => {
    const managed = loadManagedSettings((options.env ?? process.env) as NodeJS.ProcessEnv);
    if (managed.failClosed === true) return "The managed settings cannot be read.";
    const policies = [managed.settings.tools, options.getPermissionProfile?.()?.tools].filter(
      (policy) => (policy?.deny?.length ?? 0) + (policy?.ask?.length ?? 0) > 0,
    );
    if (policies.length === 0) return undefined;
    const annotations = tool !== undefined ? ownField(tool, "annotations") : undefined;
    const { commandLine, context } = managedPolicyCall(
      {
        toolName: call.name,
        arguments: call.arguments,
        ...(annotations !== undefined ? { annotations } : {}),
      },
      options.workspaceRoot ?? process.cwd(),
      options.sharedRoot,
    );
    for (const policy of policies) {
      const reason = managedToolPolicyMayStop(policy, call.name, commandLine, context);
      if (reason !== undefined) return reason;
    }
    return undefined;
  };
}
