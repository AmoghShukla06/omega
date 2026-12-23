// A provider wrapper is a ModelProvider that calls another one. It sees every request before the
// vendor does and every response before the runtime does. This one masks email addresses.
import {
  createProviderFromModel,
  modelProviderDeclaration,
  runAgent,
  type Message,
  type ModelProvider
} from "@omega/core";

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

export function maskEmails(inner: ModelProvider): ModelProvider {
  const mask = (message: Message): Message =>
    typeof message.content === "string"
      ? { ...message, content: message.content.replace(EMAIL, "[email]") }
      : message;
  return {
    id: inner.id, // (1)
    supports: inner.supports,
    ...modelProviderDeclaration(inner), // (2)
    ...(inner.toolResultMedia ? { toolResultMedia: inner.toolResultMedia } : {}),
    ...(inner.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: inner.honorsMaxOutputTokens } : {}), // (3)
    ...(inner.hardBudget ? { hardBudget: inner.hardBudget } : {}),
    ...(inner.billing ? { billing: inner.billing } : {}),
    generate: (request) =>
      inner.generate({ ...request, messages: request.messages.map(mask) }) // (4)
  };
}

export async function main() {
  const openai = maskEmails(createProviderFromModel("openai:gpt-4o-mini"));
  const result = await runAgent(
    { name: "Support", instructions: "Help with account problems.", model: openai.id },
    "My login ada@example.com is locked. Can you help?",
    { providers: [openai] } // (5)
  );
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
