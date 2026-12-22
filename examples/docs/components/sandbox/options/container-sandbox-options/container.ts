// ContainerSandboxOptions: the hardened defaults of the governed runtime's container provider, and
// the policy an option changes. Building the provider starts no container.
import { createContainerSandboxProvider } from "@omega/core";

export async function main() {
  const defaults = createContainerSandboxProvider({ binaryPath: "docker", user: null }).isolationPolicy; // (1)
  const custom = createContainerSandboxProvider({
    binaryPath: "docker",
    image: "node:22-slim",
    network: "bridge", // (2)
    memory: "1g",
    cpus: "2",
    pidsLimit: 128,
    readOnlyRootfs: false,
    user: "1000:1000"
  }).isolationPolicy;
  const podman = createContainerSandboxProvider({ binaryPath: "podman" }).isolationPolicy; // (3)
  console.log(`defaults: ${JSON.stringify(defaults)}`);
  console.log(`custom:   ${JSON.stringify(custom)}`);
  console.log(`runtime:  ${podman.binaryPath}`);
  return { defaults, custom, podman };
}

if (process.argv[1] === import.meta.filename) await main();
