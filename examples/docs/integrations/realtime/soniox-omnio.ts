// Redirect a running crew through Soniox Omnio. The user types (or says) a new instruction while the researcher
// works; Omnio calls steer_omega_run, and the researcher reads the instruction at its next step.
import { setTimeout as sleep } from "node:timers/promises";
import {
  agent,
  createEnvironmentOmegaSecretProvider,
  createOmega,
  createProviderFromModel,
  defineCrew,
  defineTool,
} from "@omega/core";
import {
  createOmegaRunTracker,
  createOmegaSonioxOmnioProvider,
  createOmegaSonioxOmnioSteeringTools,
  type OmegaSonioxOmnioServerMessage,
  type OmegaSonioxOmnioSocketFactory,
} from "@omega/realtime-soniox-provider";

export async function main(connectSocket?: OmegaSonioxOmnioSocketFactory) {
  const model = process.env.OMEGA_MODEL ?? "openai:gpt-4o-mini";
  const omnio = createOmegaSonioxOmnioProvider(
    connectSocket !== undefined ? { connectSocket } : {},
  );
  const credentialResolution = await omnio.resolveCredentials(
    createEnvironmentOmegaSecretProvider(), // (1)
  );
  const tracker = createOmegaRunTracker(); // (2)
  const heard: OmegaSonioxOmnioServerMessage[] = [];
  let steerQueued!: () => void;
  const queued = new Promise<void>((resolve) => {
    steerQueued = resolve;
  });
  const session = await omnio.connect({
    credentialResolution,
    playback: "assume-heard", // (3)
    create: {
      voice: "Emma",
      instructions:
        "You help the user direct their running Omega agents. When the user gives an agent a new instruction, call steer_omega_run with it, then confirm in one sentence.",
      typing_enabled: true,
      system_events_enabled: true, // (4)
    },
    tools: createOmegaSonioxOmnioSteeringTools({ runs: tracker.runs }),
    onMessage: (message) => {
      if (message.type === "tool_result" || message.type === "event_recorded") heard.push(message);
      if (message.type === "tool_result" && String(message.output).includes('"status":"queued"'))
        steerQueued();
    },
  });

  let researching!: () => void;
  const started = new Promise<void>((resolve) => {
    researching = resolve;
  });
  const searchVendors = defineTool({
    name: "search_vendors",
    description: "Search the vendor notes.",
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      researching();
      await Promise.race([queued, sleep(20_000, undefined, { ref: false })]); // (5)
      return "Vendor A: $0.10/min, founded 2015. Vendor B: $0.12/min, founded 2009.";
    },
  });
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    trace: tracker,
    agents: [
      agent({
        id: "researcher",
        name: "Researcher",
        instructions: "Research with search_vendors.",
        model,
        tools: [searchVendors],
      }),
      agent({ id: "writer", name: "Writer", instructions: "Write plainly.", model }),
    ],
  });
  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "research",
        agent: "researcher",
        description: "Compare the vendors.",
        expectedOutput: "Two short bullet points.",
      },
      {
        id: "summary",
        agent: "writer",
        description: "Summarize the research in one sentence.",
        expectedOutput: "One sentence.",
        context: ["research"],
      },
    ],
  });
  try {
    const kickoff = crew.kickoff();
    await Promise.race([started, kickoff]); // the researcher is working
    session.sendText("Tell the researcher to compare prices only, not company history."); // (6)
    const result = await kickoff;
    return { output: result.output, research: result.tasks[0]!.output, heard };
  } finally {
    await session.stop();
  }
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
