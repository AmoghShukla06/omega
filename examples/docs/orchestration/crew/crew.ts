// A two-task crew: a researcher's notes feed a writer through `context`; `{topic}` comes from the
// kickoff inputs. Both tasks run on the caller's app, one after the other.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { agent, createOmega, createProviderFromModel, defineCrew } from "@future-agi/omega-core";

export async function main() {
  const model = process.env.OMEGA_MODEL ?? "openai:gpt-6.3-astra";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({ id: "researcher", name: "Researcher", instructions: "Find facts.", model }),
      agent({ id: "writer", name: "Writer", instructions: "Write plainly.", model }),
    ],
  });
  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "research",
        agent: "researcher",
        description: "List two facts about {topic}.", // (1)
        expectedOutput: "Two short bullet points.",
      },
      {
        id: "summary",
        agent: "writer",
        description: "Write one sentence about {topic} for {audience}.",
        expectedOutput: "One sentence.",
        context: ["research"], // (2)
      },
    ],
  });
  return crew.kickoff({ topic: "tides", audience: "children" }); // (3)
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    console.log(JSON.stringify(await main(), null, 2));
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    console.error(cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause));
    process.exitCode = 1;
  }
}
