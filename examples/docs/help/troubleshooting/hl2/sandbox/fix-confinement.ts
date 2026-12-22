// Fix for "Sandbox shell confinement is required but unavailable": ask for confinement where the
// host has it, and check what is enforced before you rely on it.
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    confineShell: "auto" // (1)
  });
  const { shell } = sandbox.describeConfinement(); // (2)
  const result = await sandbox.run({ command: "node", args: ["--version"] });
  return { writeConfinement: shell.writeConfinement, mountNamespace: shell.mountNamespace?.enforced, exitCode: result.exitCode };
}
