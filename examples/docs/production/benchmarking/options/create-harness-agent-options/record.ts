// CreateHarnessAgentOptions.browserOriginPolicy: what the run record says about browser access. It
// configures nothing; it only tells the record what policy your injected browser tools enforce.
import { createHarnessAgent, leanProfile } from "@omega/agent-harness";
import { knownSurfaceFact, tool, type ModelProvider } from "@omega/core";

const browse = tool({
  name: "browse",
  description: "Open a page on the docs site.",
  inputSchema: { url: "string" },
  annotations: { readOnly: true },
  execute: ({ url }: { url: string }) => ({ url, title: "Docs" })
});

export async function main(provider: ModelProvider) {
  const profile = leanProfile({ webSearch: false });
  const task = { taskId: "open", goal: "Open the docs." };
  const builtIn = await createHarnessAgent({ provider, profile, sandboxKind: "local" }).runTask(task); // (1)
  const injected = await createHarnessAgent({ provider, profile, extraTools: [browse], sandboxKind: "local" }) // (2)
    .runTask(task);
  const declared = await createHarnessAgent({
    provider,
    profile,
    extraTools: [browse],
    browserOriginPolicy: knownSurfaceFact({
      kind: "allowlist",
      origins: ["https://docs.example.com"]
    }),
    sandboxKind: "local" // (3)
  }).runTask(task);
  const policy = (result: typeof builtIn) =>
    result.surfaceParityAttestation?.facts.browserOriginPolicy;
  return [builtIn, injected, declared].map(policy);
}
