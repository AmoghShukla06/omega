/**
 * The run settings a project's `.omega/chat.config.json` sets only in a trusted directory.
 *
 * The file comes with the repository, so it can be there before anybody read it. These settings decide how long a run
 * goes on, what it costs and how much of it is checked. Outside a trusted directory they are left out of the merge, as
 * `permissionMode` and `setup` are, and the user's own values apply. `backend` and `model` are not among them: `/model`
 * saves the user's own choice in the project file.
 */
import { DEFAULT_CHAT_MAX_RETRIES } from "./retry-policy.js";
import type { ChatConfig, ChatConfigDiagnostic } from "./config.js";

const TRUST_GATED_PROJECT_RUN_SETTINGS = [
  "maxRetries",
  "firstByteTimeoutMs",
  "streamIdleTimeoutMs",
  "thinking",
  "verifyMode",
  "verifyGate",
  "societyAuto",
] as const;

/** The run settings of `project` that an untrusted directory withholds: those that differ from `user`'s own. */
export function projectRunSettingsToWithhold(
  project: ChatConfig,
  user: ChatConfig,
): readonly (typeof TRUST_GATED_PROJECT_RUN_SETTINGS)[number][] {
  return TRUST_GATED_PROJECT_RUN_SETTINGS.filter((key) => {
    if (project[key] === undefined || project[key] === user[key]) return false;
    // Fewer retries than the user would make only end a failing run sooner, and `omega setup` saves a count here.
    return !(
      key === "maxRetries" && project.maxRetries! <= (user.maxRetries ?? DEFAULT_CHAT_MAX_RETRIES)
    );
  });
}

/** `project` without {@link projectRunSettingsToWithhold}, and one diagnostic that names them (no values). */
export function withholdProjectRunSettings(
  project: ChatConfig,
  user: ChatConfig,
  file: string,
): { readonly project: ChatConfig; readonly diagnostics: ChatConfigDiagnostic[] } {
  const withheld = projectRunSettingsToWithhold(project, user);
  if (withheld.length === 0) return { project, diagnostics: [] };
  const kept: { -readonly [K in keyof ChatConfig]: ChatConfig[K] } = { ...project };
  for (const key of withheld) delete kept[key];
  return {
    project: kept,
    diagnostics: [
      {
        code: "trust-withheld",
        source: "project",
        file,
        ...(withheld.length === 1 ? { path: withheld[0]! } : {}),
        message: `Project chat config ${withheld.join(", ")} not used: this directory is not trusted, so your own run settings apply (trust it with /trust, or omega chat --trust-directory trusted).`,
      },
    ],
  };
}

/**
 * The full-screen chat's launch message for what a project file asked for and did not get, and for an offline backend it
 * chose, or `undefined`. The `setup` block is left out: a saved setup is there on every launch of an undecided directory, and `/instructions` lists it.
 */
export function launchConfigNote(diagnostics: readonly ChatConfigDiagnostic[]): string | undefined {
  const notes = diagnostics
    .filter(
      ({ code, path }) =>
        (code === "trust-withheld" && path !== "setup") || code === "offline-backend",
    )
    .map((note) => note.message);
  return notes.length > 0 ? notes.join("\n") : undefined;
}
