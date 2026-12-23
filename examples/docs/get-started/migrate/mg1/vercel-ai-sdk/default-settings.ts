// wrapLanguageModel with a middleware, ported: a provider wrapper is a ModelProvider that calls
// another one. This one does what defaultSettingsMiddleware does for temperature.
import {
  createProviderFromModel,
  modelProviderDeclaration,
  runAgent,
  type ModelProvider
} from "@omega/core";

export function withDefaultTemperature(inner: ModelProvider, temperature: number): ModelProvider {
  return {
    id: inner.id, // (1)
    supports: inner.supports,
    ...modelProviderDeclaration(inner),
    ...(inner.toolResultMedia ? { toolResultMedia: inner.toolResultMedia } : {}),
    ...(inner.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: inner.honorsMaxOutputTokens } : {}),
    ...(inner.hardBudget ? { hardBudget: inner.hardBudget } : {}),
    ...(inner.billing ? { billing: inner.billing } : {}),
    generate: (request) =>
      inner.generate({ ...request, temperature: request.temperature ?? temperature }) // (2)
  };
}

export async function main() {
  const model = withDefaultTemperature(createProviderFromModel("openai:gpt-4o-mini"), 0.2);
  const result = await runAgent(
    { name: "Namer", instructions: "Answer with one name.", model: model.id },
    "Name a bakery.",
    { providers: [model] } // (3)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
