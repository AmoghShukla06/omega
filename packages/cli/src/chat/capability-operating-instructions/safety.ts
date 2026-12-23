import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

/** Tools whose calls touch local paths and can therefore hit the chat sandbox's protected paths. */
const LOCAL_PATH_TOOLS = ["shell", "terminal_exec", "grep", "find_files", "file_list", "file_read"] as const;

export function safetyCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  return [
    ...(names.has("safety_status") ? safetyStatusInstructions() : []),
    // Also gated on the tools that can hit the denylist, not only on `safety_status`: without this line
    // a coding turn probes `.git` and fails on the sandbox whenever the status organ is not loaded.
    ...(names.has("safety_status") || LOCAL_PATH_TOOLS.some((name) => names.has(name))
      ? [PROTECTED_LOCAL_PATHS_INSTRUCTION]
      : []),
    // the runtime masks secrets in a tool result before the model reads it and says so in the result; without
    // this line the model described a masked value as one it read and left out.
    ...(names.size > 0 ? [MASKED_VALUE_INSTRUCTION] : []),
  ];
}

const MASKED_VALUE_INSTRUCTION =
  "When a tool result says Omega masked a secret, its value was not shown to you: do not say you saw, read or withheld it by choice; " +
  "say Omega masked it before you saw it.";

const PROTECTED_LOCAL_PATHS_INSTRUCTION =
  "Protected local paths are denied by the chat sandbox: `.git`, `.env` and its variants such as `.env.local` (not templates such as `.env.example`), `.ssh`, `secrets`, and `.omega`. " +
  "Do not probe or mention those local paths in shell commands; for coding tasks, clone into an explicit " +
  "working directory and inspect normal source files with list/find/read/grep instead of checks like `test -d .git`. " +
  "Remote repository URLs ending in `.git` are allowed when they are the clone URL.";

function safetyStatusInstructions(): readonly string[] {
  return [
    "Use `safety_status` when you need to know the current approval/sandbox posture before proposing autonomous, " +
    "background, scheduled, shell, edit, or merge-review work; it is read-only and reports permission mode, " +
    "session-approved shell prefixes, extra read roots, sandbox denylist, and safe operator commands.",
    statusNextActionsClaimBlocker({
      toolName: "safety_status",
      claimScope: "autonomous/shell/edit/background/merge work",
      examples: "plan mode blocks mutation, risky tools need approval, approved prefixes or read roots are missing, or background work must pass the merge gate",
    }),
    "Do not weaken safety posture yourself: use the returned commands only as operator guidance, and let risky " +
    "tools continue through Omega approval gates.",
  ];
}
