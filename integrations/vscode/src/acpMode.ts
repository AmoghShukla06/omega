import type { AcpMode } from "./acpClient.js";
import type { VsCodeApi } from "./vscode-types.js";

/**
 * The mode for new sessions, from `omega.acp.mode`. It says what may run without a question, so a project (its
 * `.vscode/settings.json` or a workspace file) can only make it stricter: `read-only` is taken from there, and any
 * other project value is ignored.
 */
export function configuredAcpMode(vscode: Pick<VsCodeApi, "workspace">): AcpMode {
  const { workspace } = vscode;
  // Without the folder, VS Code leaves out the folder's own settings when a workspace file is open.
  const folder = workspace.workspaceFolders?.[0]?.uri;
  const set = workspace.getConfiguration("omega", folder).inspect<AcpMode>("acp.mode");
  if (set?.workspaceValue === "read-only" || set?.workspaceFolderValue === "read-only") {
    return "read-only";
  }
  return set?.globalValue ?? set?.defaultValue ?? "default";
}
