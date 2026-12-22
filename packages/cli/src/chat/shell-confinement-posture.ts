import type { LocalSandbox } from "@omega/core";

/** The part of a sandbox confinement report this posture reads: chat's shell and its Linux mount namespace, when reported. */
export interface ShellMountNamespaceReport {
  readonly shell: {
    readonly writeConfinement?: "enforced" | "unenforced";
    readonly mountNamespace?: { readonly enforced: boolean };
  };
}

/**
 * Whether a confinement report says chat's shell runs WITHOUT its Linux mount namespace. No mount namespace report (off
 * Linux, or with mount confinement off) is false.
 */
export function confinementReportUnconfined(report: ShellMountNamespaceReport): boolean {
  const shell = report.shell;
  if (shell.writeConfinement === "unenforced") return true;
  const mount = shell.mountNamespace;
  return mount !== undefined && !mount.enforced;
}

/**
 * Whether the sandbox reports that chat's shell runs WITHOUT its Linux mount namespace (user namespaces unavailable,
 * tools missing, or the plan failed), so home credential stores stay readable to a command. Off Linux, or with mount
 * confinement off, there is no report and this is false. A report that cannot be read counts as unconfined (fail closed).
 */
export function chatShellUnconfined(sandbox: LocalSandbox): boolean {
  const describe = (sandbox as { describeConfinement?: unknown }).describeConfinement;
  if (typeof describe !== "function") return false;
  try {
    return confinementReportUnconfined(describe.call(sandbox) as ReturnType<LocalSandbox["describeConfinement"]>);
  } catch {
    return true;
  }
}
