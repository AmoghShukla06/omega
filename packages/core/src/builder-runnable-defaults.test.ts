import { describe, expect, it } from "vitest";
import {
  OMEGA_DEFAULT_BUILDER_MODEL,
  createAgentBuilderPlanFromBrief,
  createAgentSpecFromBuilderTemplate,
  createOmegaAppFromBrief,
  createPersonalAgentKit,
  resolveDefaultBuilderModel,
  runAgent
} from "./index.js";

describe("builder, kit, template, and brief-app runnable defaults", () => {
  it("runs an unedited brief plan through stock runAgent with no env keys", async () => {
    const plan = createAgentBuilderPlanFromBrief(
      "A support agent that answers customer questions about order status and refunds.",
      { env: {} }
    );

    expect(plan.agent.model).toBe("echo");
    expect(plan.agent.tools ?? []).toEqual([]);
    expect(plan.agent.skills ?? []).toEqual([]);
    expect(plan.recommendedTools.length).toBeGreaterThan(0);
    expect(plan.recommendedSkills.length).toBeGreaterThan(0);

    const output = await runAgent(plan.agent, "hello");
    expect(output.content).toContain("Echo:");
  });

  it("runs an unedited personal agent kit through stock runAgent with no env keys", async () => {
    const kit = createPersonalAgentKit({ env: {} });

    expect(kit.agent.model).toBe("echo");
    expect(kit.agent.tools ?? []).toEqual([]);
    expect(kit.agent.skills ?? []).toEqual([]);
    expect(kit.recommendedTools.length).toBeGreaterThan(0);
    expect(kit.recommendedSkills.length).toBeGreaterThan(0);

    const output = await runAgent(kit.agent, "hello");
    expect(output.content).toContain("Echo:");
  });

  it("shares the exact same default model resolver across brief plan, kit, template, and createOmegaAppFromBrief", () => {
    const cases: Array<{ label: string; env: Record<string, string | undefined>; expected: string }> = [
      { label: "empty env falls back to echo", env: {}, expected: "echo" },
      { label: "OMEGA_MODEL wins over keys", env: { OMEGA_MODEL: "google:gemini-4", OPENAI_API_KEY: "k" }, expected: "google:gemini-4" },
      { label: "OMEGA_MODEL=echo wins", env: { OMEGA_MODEL: "echo", ANTHROPIC_API_KEY: "k" }, expected: "echo" },
      { label: "ANTHROPIC_API_KEY", env: { ANTHROPIC_API_KEY: "k" }, expected: "anthropic:claude-sonnet-5-5" },
      { label: "OPENAI_API_KEY", env: { OPENAI_API_KEY: "k" }, expected: "openai:gpt-5.4" },
      { label: "GEMINI_API_KEY", env: { GEMINI_API_KEY: "k" }, expected: "google:gemini-3.5-flash-lite" },
      { label: "OPENROUTER_API_KEY", env: { OPENROUTER_API_KEY: "k" }, expected: "openrouter:anthropic/claude-sonnet-4.6" },
      { label: "DEEPSEEK_API_KEY", env: { DEEPSEEK_API_KEY: "k" }, expected: "deepseek:deepseek-flash" },
      { label: "AGENTCC_API_KEY keeps gateway default", env: { AGENTCC_API_KEY: "sk-agentcc-test-0001" }, expected: OMEGA_DEFAULT_BUILDER_MODEL }
    ];

    for (const tc of cases) {
      expect(resolveDefaultBuilderModel(tc.env), tc.label).toBe(tc.expected);
      const plan = createAgentBuilderPlanFromBrief("Triage inbound billing tickets", { env: tc.env });
      const kit = createPersonalAgentKit({ env: tc.env });
      const templateSpec = createAgentSpecFromBuilderTemplate("support-operator", { env: tc.env });
      const appFromBrief = createOmegaAppFromBrief("Triage inbound billing tickets", { env: tc.env, bundle: false });

      expect(plan.agent.model, `plan: ${tc.label}`).toBe(tc.expected);
      expect(kit.agent.model, `kit: ${tc.label}`).toBe(tc.expected);
      expect(templateSpec.model, `template: ${tc.label}`).toBe(tc.expected);
      expect(appFromBrief.plan.agent.model, `appFromBrief: ${tc.label}`).toBe(tc.expected);
    }
  });
});
