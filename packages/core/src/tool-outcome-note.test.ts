import { expect, it } from "vitest";
import { createEmbodimentProfile } from "./embodiment-profile.js";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type JsonValue,
  type ModelResponse,
} from "./index.js";

/** Runs one tool call and returns the notes the run hands to memory. */
async function notesFor(content: JsonValue): Promise<string> {
  const notes: string[] = [];
  const profile = createEmbodimentProfile({ enabled: true })!;
  let calls = 0;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: "fixture",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        calls += 1;
        return calls === 1
          ? { content: "", toolCalls: [{ id: "c1", name: "run_check", arguments: {} }] }
          : { content: "done" };
      },
    }),
    tools: new ToolRegistry().register({
      name: "run_check",
      description: "Run the check.",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return content;
      },
    }),
    embodiment: {
      ...profile,
      async afterTurn(context, outcome) {
        notes.push(outcome.episode?.content ?? "");
        return profile.afterTurn(context, outcome);
      },
    },
  });
  await runtime.run(
    { id: "a", name: "a", instructions: "x", model: "fixture", tools: ["run_check"] },
    { input: "check it" },
  );
  return notes.join("\n");
}

it("a command that exits non-zero is not noted as ok", async () => {
  expect(await notesFor({ exitCode: 1, stdout: "1 test failed", stderr: "" })).toContain(
    "Tools: run_check:exit 1.",
  );
  expect(await notesFor({ exitCode: 0, stdout: "", stderr: "" })).toContain("Tools: run_check:ok.");
  expect(await notesFor("plain text")).toContain("Tools: run_check:ok.");
});
