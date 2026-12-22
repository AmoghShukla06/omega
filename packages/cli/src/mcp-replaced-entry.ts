/** What an `omega mcp` command that saves a server did to an earlier entry of the same name. */
import type { McpServerEntry } from "./mcp-command.js";
import { createMcpSecretPlaceholders } from "./migrate/mcp-secrets.js";
import { ownField } from "./own-fields.js";

export interface ReplacedMcpEntry {
  /** The earlier address or command line, with credentials masked. */
  readonly target: string;
  /** Settings the earlier entry had and the saved one has not: `env NAME`, `header NAME` or a field name. */
  readonly noLongerSet: readonly string[];
  /** Both entries reach the same server, so the settings that were not given again are kept. */
  readonly sameServer: boolean;

  /** The earlier entry was disabled and the saved one still is. */
  readonly stillDisabled: boolean;

  /** The earlier entry was disabled and the saved one is not. */
  readonly enabledAgain: boolean;
}

function maskedTarget(entry: McpServerEntry): string {
  const secrets = createMcpSecretPlaceholders(entry.name);
  const url = ownField(entry, "url");
  const target =
    url !== undefined
      ? secrets.url(url)
      : [secrets.text(entry.command ?? "?"), ...secrets.args(entry.args ?? [])].join(" ");
  return secrets.names.reduce((text, name) => text.split(`\${${name}}`).join("[redacted]"), target);
}

/** Compares the earlier entry with the one written to the config file, so it reports what really changed. */
export function replacedMcpEntry(
  before: McpServerEntry | undefined,
  saved: McpServerEntry,
  sameServer: boolean,
): ReplacedMcpEntry | undefined {
  if (before === undefined) return undefined;
  const missing = (
    label: string,
    had: Record<string, string> = {},
    has: Record<string, string> = {},
  ): string[] =>
    Object.keys(had)
      .filter((name) => !Object.hasOwn(has, name))
      .map((name) => `${label} ${name}`);
  const own = new Set(["name", "command", "args", "url", "env", "headers", "enabled"]);
  return {
    target: maskedTarget(before),
    noLongerSet: [
      ...missing("env", before.env, saved.env),
      ...missing("header", before.headers, saved.headers),
      ...Object.keys(before).filter((field) => !own.has(field) && !Object.hasOwn(saved, field)),
    ],
    sameServer,
    stillDisabled: before.enabled === false && saved.enabled === false,
    enabledAgain: before.enabled === false && saved.enabled !== false,
  };
}

/** The line for a person, or "" when nothing was replaced. */
export function replacedMcpEntryNote(name: string, replaced: ReplacedMcpEntry | undefined): string {
  if (replaced === undefined) return "";
  return (
    (replaced.sameServer
      ? `Updated the earlier '${name}' (${replaced.target}) and kept the settings you did not give again.`
      : `Replaced the earlier '${name}' (${replaced.target}).`) +
    (replaced.noLongerSet.length > 0 ? ` No longer set: ${replaced.noLongerSet.join(", ")}.` : "") +
    (replaced.enabledAgain ? " It was disabled and is enabled now." : "") +
    (replaced.stillDisabled ? ` It is still disabled: omega mcp enable ${name}` : "") +
    "\n"
  );
}
