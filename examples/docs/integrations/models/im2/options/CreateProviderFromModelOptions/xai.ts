// The createProviderFromModel options on integrations/models/xai: a key from your secret store,
// your own fetch, one provider per tenant, and the provider registered with an app.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main(keyFromYourVault: string, fetchThroughProxy: typeof fetch) {
  const grok = createProviderFromModel("xai:grok-4.3", {
    apiKey: keyFromYourVault, // (1)
    fetch: fetchThroughProxy // (2)
  });
  const app = createOmega({
    providers: [grok], // (3)
    agents: [
      agent({ name: "Helper", instructions: "Answer in one sentence.", model: grok.id })
    ]
  });
  return app.run("What is the capital of Portugal?");
}

export function grokForTenant(settings: Record<string, string | undefined>) {
  return createProviderFromModel("xai:grok-4.3", { env: settings }); // (4)
}

if (process.argv[1] === import.meta.filename) await main(process.env.XAI_API_KEY ?? "", fetch);
