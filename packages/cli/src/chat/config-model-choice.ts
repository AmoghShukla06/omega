/**
 * The backend and model a chat config file names: which text is accepted, and which file a pair came from.
 *
 * The project file (`.omega/chat.config.json`) comes with the repository, and both names are printed before the
 * directory is trusted: the header, the status line, the resume command. A name that holds a terminal escape sequence
 * or another control character is therefore not a name: it is left out when the file is read, so no surface has to
 * clean it, and the load reports which key was ignored without repeating its value.
 */
import { homedir } from "node:os";
import path from "node:path";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { chatProviderBackendId } from "./provider-catalog-data.js";
import { valueAfter } from "./utils.js";
import type { ChatConfig, ChatConfigDiagnostic, ChatConfigDiagnosticSource } from "./config.js";

/** True for one line of text with no control character, escape sequence or bidirectional mark. */
export function isPlainConfigName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\n") &&
    !value.includes("\t") &&
    sanitizeExternalTerminalText(value) === value
  );
}

/** One warning for each of `backend` and `model` that {@link isPlainConfigName} refuses. `raw` is the file as parsed. */
export function configNameDiagnostics(
  raw: Record<string, unknown> | undefined,
  source: ChatConfigDiagnosticSource,
  file: string,
): ChatConfigDiagnostic[] {
  if (raw === undefined) return [];
  const chat =
    raw["chat"] !== null && typeof raw["chat"] === "object"
      ? (raw["chat"] as Record<string, unknown>)
      : raw;
  return (["backend", "model"] as const)
    .filter((key) => typeof chat[key] === "string" && !isPlainConfigName(chat[key]))
    .map((key) => ({
      code: "invalid-shape",
      source,
      file,
      path: key,
      message: `${source} chat config "${key}" ignored because it holds control characters.`,
    }));
}

/**
 * A saved model belongs to the backend it was saved with. When the project file names another backend and no model, the
 * user file's model is left out of the merge, so the project's backend is not asked for a model it may not have.
 */
export function withoutModelOfAnotherBackend(user: ChatConfig, project: ChatConfig): ChatConfig {
  if (
    user.backend === undefined ||
    project.backend === undefined ||
    sameBackend(user.backend, project.backend)
  )
    return user;
  const { model: _otherBackendsModel, ...rest } = user;
  return rest;
}

// The user file's own backend and model, by the merged config a project file may have replaced them in.
const userModelChoices = new WeakMap<ChatConfig, Pick<ChatConfig, "backend" | "model">>();

/** Keep the user file's own pair with the merged config, for {@link userModelForBackend}, and the file of its backend. */
export function recordUserModelChoice(
  merged: ChatConfig,
  user: ChatConfig,
  backendFile?: string,
): void {
  userModelChoices.set(merged, user);
  if (backendFile !== undefined) backendFiles.set(merged, backendFile);
}

// The config file the merged config's backend was read from.
const backendFiles = new WeakMap<ChatConfig, string>();

/**
 * The file that saves the backend a launch runs on, as a message shows it, or `undefined` when the backend came from
 * `--backend` or from the provider named in `--model`. `cfgArgs` are the launch arguments after the config was applied.
 */
export function savedBackendFile(
  args: readonly string[],
  cfgArgs: readonly string[],
  config: ChatConfig,
  where: { readonly workspaceRoot: string; readonly env: NodeJS.ProcessEnv },
): string | undefined {
  const file = backendFiles.get(config);
  if (
    file === undefined ||
    args.includes("--backend") ||
    valueAfter(cfgArgs, "--backend") !== config.backend
  )
    return undefined;
  const inProject = path.relative(where.workspaceRoot, file);
  const under = (dir: string | undefined) =>
    dir !== undefined && dir.length > 1 && file.startsWith(`${dir}${path.sep}`);
  const home = where.env["HOME"] ?? homedir();
  const omegaHome = where.env["OMEGA_HOME"];
  // Never the absolute path: a refusal can be pasted or logged, and the variable says where to look as well.
  const shown =
    !inProject.startsWith("..") && !path.isAbsolute(inProject)
      ? inProject
      : under(home)
        ? `~${file.slice(home.length)}`
        : under(omegaHome)
          ? `$OMEGA_HOME${file.slice(omegaHome!.length)}`
          : path.basename(file);
  return sanitizeExternalTerminalText(shown).replace(/[\t\n]+/gu, " ");
}

/**
 * The model the user's own config saves for `backend`, or `undefined`. A project file that names another backend takes
 * the user's pair out of the merged config; a `--backend` that goes back to the user's backend gets its model back,
 * instead of the first model that provider lists.
 */
export function userModelForBackend(
  merged: ChatConfig,
  backend: string | undefined,
): string | undefined {
  const user = userModelChoices.get(merged);
  return backend !== undefined && user?.backend !== undefined && sameBackend(user.backend, backend)
    ? user.model
    : undefined;
}

function sameBackend(a: string, b: string): boolean {
  return chatProviderBackendId(a) === chatProviderBackendId(b);
}

/** What stands for a saved backend's name that a refusal does not show: where to read it. */
export function savedBackendNotShown(file: string): string {
  return `the backend name saved in ${file} (not shown)`;
}
