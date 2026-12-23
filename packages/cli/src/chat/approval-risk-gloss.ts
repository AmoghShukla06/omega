/**
 * describeApprovalFactor — the ONE English sentence for a matched approval risk factor.
 *
 * The gate classifies a request into an internal factor id (`destructive_tool`, `file_delete`, …).
 * That id is a mechanism name, not a user-facing sentence: an approval card reading
 * `⚠ Omega wants to run this command · risk: destructive_tool` for `ls -la` teaches the reader that
 * the warning is noise, and a reader who learns to ignore the gate is the security problem this gate
 * exists to prevent. The classification is unchanged — only how it is SAID.
 *
 * Returns `undefined` for an id with no gloss so a caller can fall back to the id verbatim (a factor
 * supplied by a provider or a future rule is still shown, never swallowed).
 */
export function describeApprovalFactor(factor: string): string | undefined {
  switch (factor) {
    case "recursive_force_remove":
    case "recursive_force_remove_root":
      return "recursive force-remove can delete files irrecoverably";
    case "git_force_push":
      return "force-push can overwrite remote history";
    case "git_push":
      return "pushes commits or refs to a remote repository";
    case "git_network":
      return "contacts a remote Git server or URL";
    case "git_command_hook":
      return "configures a Git hook or pager that executes an arbitrary command";
    case "outside_workspace_path":
      return "references a path or symlink resolving outside the workspace";
    case "privilege_escalation":
      return "runs with elevated privileges";
    case "world_writable_chmod":
      return "makes files world-writable";
    case "format_filesystem":
      return "formats a filesystem (data loss)";
    case "raw_disk_write":
    case "write_to_block_device":
      return "writes directly to a block device (data loss)";
    case "host_power_control":
      return "controls host power (shutdown/reboot)";
    case "remote_pipe_to_shell":
      return "pipes a remote payload into a shell";
    case "fork_bomb":
      return "a fork bomb can exhaust the host";
    case "unknown_destructive_shape":
      return "a destructive command shape (mass delete / in-place wipe / raw write) — gated conservatively";
    case "opaque_or_egress_shape":
      return "runs an opaque inline payload or can send data off this machine — gated conservatively";
    case "command_substitution_shape":
      return "runs a nested command whose output this line uses — the payload is not visible here";
    case "unresolvable_shell_construct":
      return "part of this line is decided only when the shell runs it ($(…), eval, a nested shell, a program name built at run time), so the sandbox cannot check it in advance";
    case "confined_file_delete":
      return "deletes files (rm / find -delete) — asked every time: the shell is kernel-confined to the workspace and .git is write-protected, so committed work can be restored, but untracked or uncommitted files it deletes cannot";
    case "unresolvable_path_shape":
      return "a path here is settled only when the shell runs the line (a variable the guard cannot follow, a ${…} it cannot evaluate, a quoted pattern under a protected path) or it names a protected path without showing what is in it, so the protected-path check cannot see it in advance";
    case "writes_workspace_file":
      return "this command line writes a file, so it is asked the way a file edit is";
    case "file_edit":
      return "a file edit — review the diff before it lands";
    case "file_delete":
      return "deleting a file is irreversible";
    case "orchestration":
      // Deliberately NOT "each lane asks": what a lane's gated call does depends on how that lane's
      // approval handler is wired (see the shell lane's background-runtime hazard). What is true on every
      // surface is that this consent never approves a lane's edit or command.
      return "plans the work and starts background lanes — their file edits and shell commands stay behind the approval gate and sandbox";
    case "orchestration_script":
      return "a model-written script, run in a sandbox with the network off; it can start read-only helper agents";
    case "orchestration_script_no_agents":
      // The card's static reading found no agent call. Said as what the script names, not as a promise about
      // what it does at run time: the script on the card is what runs.
      return "a model-written script, run in a sandbox with the network off; it names no helper agents";
    case "destructive_tool":
      return "this tool can change or destroy state, so every call is asked";
    case "mutating_tool":
      return "the tool can change workspace or external state";
    case "open_world_tool":
      return "the tool can contact or act outside the local workspace";
    case "web_fetch_egress":
      return "fetches a public URL on a host not in this session's allowlist";
    case "web_fetch_high_entropy_egress":
      return "fetches a public URL carrying a sensitive or high-entropy query/path payload";
    case "tool_risk_high":
      return "the tool is annotated as high risk";
    case "tool_risk_critical":
      return "the tool is annotated as critical risk";
    case "unknown_tool_risk":
      return "the tool approval lacks enough safety metadata, so it is gated conservatively";
    case "unconfined_shell":
      return "this host gives the shell no filesystem isolation, so no command runs unasked (see omega doctor sandbox)";
    case "line_not_fully_checked":
      return "Omega could not finish checking this line, so deny rules and protected paths were not applied to it";
    default:
      return undefined;
  }
}

/**
 * The suffix an approval card puts after its headline. A known factor becomes its sentence; an
 * unknown one keeps the `risk: <id>` form so nothing is hidden from the operator.
 */
export function approvalFactorSuffix(factor: string): string {
  return describeApprovalFactor(factor) ?? `risk: ${factor}`;
}
