/**
 * What the full-screen chat does with a yes on the trust card besides applying it: a chat whose start was refused starts
 * in place, and an answer about a models.json provider that was not saved says so.
 */
import type { ProjectProviderEntry } from "../../connect/project-provider-boundary.js";
import type { DirectoryTrustDecision } from "../directory-trust.js";
import { safeTuiError, safeTuiText } from "./error-safety.js";
import type { ChatTuiController } from "./types.js";

type RestartableController = Partial<
  Pick<ChatTuiController, "hasStartupFailure" | "retryStart" | "refreshModelOptions">
>;

/** Start the chat again after a yes, when its start was refused: the folder's provider may be in use now. */
export async function startAfterTrustAnswer(
  controller: RestartableController,
  decision: DirectoryTrustDecision,
  say: (text: string) => void,
): Promise<void> {
  if (decision !== "trusted") return;
  controller.refreshModelOptions?.(); // the picker stops listing them as waiting
  if (controller.hasStartupFailure?.() !== true || controller.retryStart === undefined) return;
  say("starting this chat with your answer…");
  try {
    const started = await controller.retryStart();
    say(
      started.ok
        ? "✓ session started — ready for prompts."
        : safeTuiText(`still not started: ${started.reason ?? "the start failed again"}`),
    );
  } catch {
    say(safeTuiError("TUI-STARTUP-001", "Session start"));
  }
}

/** Said after a yes with remember off, in a folder whose trust is saved: the providers it covered are asked about again. */
export function sessionProvidersNote(
  covered: readonly ProjectProviderEntry[],
  saved: DirectoryTrustDecision | undefined,
): string {
  const ids = covered.filter((entry) => entry.conflict === undefined).map((entry) => entry.id);
  return saved === "trusted" && ids.length > 0
    ? ` It also needs your answer about ${ids.join(", ")} again: turn on remember in /trust to keep it.`
    : "";
}
