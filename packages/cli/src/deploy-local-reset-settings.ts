import { maskRevisionOutput, type LocalResetSettingsPreview } from "@omega/agent-server";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import { maskForDisplay } from "./display-cut.js";
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { droppedSecretsReason, type DroppedSecrets } from "./deploy-local-dropped-secrets.js";
import { mayBePrinted } from "./deploy-local-record-proof.js";
import { deployCommandLine, withSecretFlags } from "./deploy-pasteable.js";

export class ResetSettingsConfirmationRequired extends DeployConfirmationRequired {}

/**
 * The only stored env set names whose values the preview shows: named non-secret settings. Every other stored value is
 * shown as its name and length alone, never a byte of it, whatever this invocation remembers: a stored value
 * is not necessarily registered or remembered in this process, so no mask can be relied on to find it.
 */
const SHOWN_SETTING_VALUES: ReadonlySet<string> = new Set(["LOG_LEVEL", "NODE_ENV", "PORT", "TZ"]);

function displaySetting(key: string, value: string, output: DeployOutputRedactor): string {
  if (!SHOWN_SETTING_VALUES.has(key)) {
    const length = Array.from(value).length;
    return `${key} (set, ${length} ${length === 1 ? "char" : "chars"})`;
  }
  // The whole value is masked (this invocation's secrets, every known secret shape, then every registered value) before it is cut,
  // so a cut cannot split a secret into a part no mask matches.
  const characters = Array.from(maskForDisplay(maskRevisionOutput(output.text(value), [])));
  const clipped = characters.length > 40 ? `${characters.slice(0, 40).join("")}…` : characters.join("");
  return `${key}=${clipped.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}`;
}

function settingsDescription(preview: Exclude<LocalResetSettingsPreview, { kind: "pending" }>, output: DeployOutputRedactor): string {
  if (preview.kind === "damaged") return preview.description;
  if (preview.kind === "unproven") {
    return `settings set with env set on revision ${preview.fromRevision} (the record is not proven to be this machine's)`;
  }
  const settings = preview.settings.map(([key, value]) => displaySetting(key, value, output));
  const list = settings.length === 1 ? settings[0] : `${settings.slice(0, -1).join(", ")} and ${settings.at(-1)}`;
  return `${list} (set with env set on revision ${preview.fromRevision})`;
}

export function resetSettingsRefusal(preview: LocalResetSettingsPreview, dropped: DroppedSecrets | undefined, name: string,
  args: readonly string[], output: DeployOutputRedactor): ResetSettingsConfirmationRequired {
  const same = (word: string) => output.text(word) === word;
  const command = (words: readonly string[]) => {
    const line = deployCommandLine(words, same);
    return line !== undefined && same(line) ? line : undefined;
  };
  const withoutReset = args.filter((word) => word !== "--reset-settings");
  const keep = dropped === undefined ? command(withoutReset)
    : dropped.withheld === true || !dropped.names.every(mayBePrinted) ? undefined
      : command(withSecretFlags(withoutReset, dropped.names));
  const confirm = command([...args, "--yes"]);
  const them = dropped === undefined && preview.kind === "settings" && preview.settings.length === 1 ? "it" : "them";
  const reason = preview.kind === "pending"
    ? "--reset-settings could drop settings set with env set, but a pending deployment prevents an exact preview. Nothing was deployed."
    : `--reset-settings would drop ${settingsDescription(preview, output)}${preview.keptLimits}. Nothing was deployed.`;
  return new ResetSettingsConfirmationRequired([
    ...(dropped === undefined ? [] : [`${droppedSecretsReason(dropped, name)}.`]),
    reason,
    confirm === undefined ? "Add --yes to confirm." : `${dropped === undefined ? `To drop ${them}` : "To confirm both"}: ${confirm}`,
    keep === undefined ? `To keep ${them}, remove --reset-settings${dropped === undefined ? "" : " and pass --secret NAME for each recorded secret"}.` : `To keep ${them}: ${keep}`
  ].join("\n"));
}
