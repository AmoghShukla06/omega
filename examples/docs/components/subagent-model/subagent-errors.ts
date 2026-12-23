import {
  agent, createOmega, OmegaModelSelectionError, OmegaSubagentModelError, type SubagentModelPolicy
} from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

export async function main() {
  const leadModel = scriptedModel({ id: "mistral:mistral-large-latest", turns: ["Lead answer."] });
  const otherModel = scriptedModel({ id: "google:gemini-3.5-flash", turns: ["Alternate answer."] });
  const lead = agent({
    id: "lead", name: "Lead", model: leadModel.id, instructions: "Answer briefly.", memory: false
  });
  const app = createOmega({
    agents: [lead], providers: [leadModel, otherModel], autoTracing: false
  });

  // These requests fail validation before the lead or a child makes a model call.
  async function showRefusal(options: {
    subagentModelPolicy: SubagentModelPolicy;
    subagentModelId?: string;
  }) {
    try {
      await app.run("lead", "Find out how bees share locations.", options);
    } catch (error) {
      if (error instanceof OmegaSubagentModelError) {
        console.log(error.code, error.field, error.message);
        return error;
      }
      if (error instanceof OmegaModelSelectionError) {
        console.log(error.code, error.field, error.message);
        return error;
      }
      throw error;
    }
    throw new Error("Expected a model refusal.");
  }

  const malformed = await showRefusal({
    subagentModelPolicy: { mode: "allowed-list", modelIds: [] }
  });
  const malformedEntry = await showRefusal({
    subagentModelPolicy: { mode: "allowed-list", modelIds: ["openai:gpt-4o-mini", "not valid"] }
  });
  const unknown = await showRefusal({
    subagentModelPolicy: { mode: "fixed" }, subagentModelId: "missing-model"
  });
  const unlisted = await showRefusal({
    subagentModelPolicy: {
      mode: "allowed-list",
      modelIds: ["openai:gpt-4o-mini", leadModel.id, "groq:openai/gpt-oss-120b",
        "openrouter:qwen/qwen3-coder", "xai:grok-4.3", "deepseek:deepseek-flash"]
    },
    subagentModelId: otherModel.id // Registered, but not listed.
  });
  return { malformed, malformedEntry, unknown, unlisted, modelCalls: leadModel.calls + otherModel.calls };
}

if (process.argv[1] === import.meta.filename) await main();
