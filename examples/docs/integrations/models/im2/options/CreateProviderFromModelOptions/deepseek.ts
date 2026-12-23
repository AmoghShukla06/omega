// The createProviderFromModel options on integrations/models/deepseek: a key from your secret
// store, your own fetch, one provider per tenant, and the provider registered with an app.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main(keyFromYourVault: string, fetchThroughProxy: typeof fetch) {
  const deepseek = createProviderFromModel("deepseek:deepseek-flash", {
    apiKey: keyFromYourVault, // (1)
    fetch: fetchThroughProxy // (2)
  });
  const app = createOmega({
    providers: [deepseek], // (3)
    agents: [
      agent({ name: "Helper", instructions: "Answer in one sentence.", model: deepseek.id })
    ]
  });
  return app.run("What is the capital of Portugal?");
}

export function deepseekForTenant(settings: Record<string, string | undefined>) {
  return createProviderFromModel("deepseek:deepseek-flash", { env: settings }); // (4)
}

if (process.argv[1] === import.meta.filename) await main(process.env.DEEPSEEK_API_KEY ?? "", fetch);
