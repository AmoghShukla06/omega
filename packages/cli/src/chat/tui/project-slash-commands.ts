// Apart from slash.ts, which the first chat screen loads: these two files bring @omega/core with them.
import { discoverExtensionCommands } from "../../chat-slash-registry.js";
import { workspaceOmegaStoresTrusted } from "../scheduler-store.js";
import { projectSlashCommandEntriesFromSpecs, type TuiSlashCommandInfo } from "./slash.js";

/** Read the trusted workspace extension point fresh so picker/help state can follow edits and trust changes. */
export function projectSlashCommandEntries(
  workspaceRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  reservedNames: ReadonlySet<string> = new Set(),
): readonly TuiSlashCommandInfo[] {
  if (workspaceRoot === undefined || !workspaceOmegaStoresTrusted({ workspaceRoot, env })) {
    return [];
  }
  return projectSlashCommandEntriesFromSpecs(
    discoverExtensionCommands(workspaceRoot, reservedNames).accepted,
  );
}
