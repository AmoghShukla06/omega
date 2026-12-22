import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, type ModelProvider, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { chatCapabilityOperatingInstructions } from "./capability-operating-instructions/index.js";
import { omegaCliSelfHelpBlock } from "./capability-operating-instructions/identity.js";
import { CHAT_COMMAND_PALETTE } from "./command-palette.js";
import { DESIGNER_THEME_IDS } from "./tui/themes.js";

interface SelfHelpEvalCase {
  readonly id: "themes" | "model-switch" | "update-rollback";
  readonly prompt: string;
  readonly requiredSubstrings: readonly string[];
  readonly forbiddenSubstrings: readonly string[];
}

const CHAT_SELF_HELP_EVAL_CASES: readonly SelfHelpEvalCase[] = [
  {
    id: "themes",
    prompt: "How do I switch the theme, and which themes are there?",
    requiredSubstrings: ["/theme", ...DESIGNER_THEME_IDS],
    forbiddenSubstrings: ["settings/Appearance"],
  },
  {
    id: "model-switch",
    prompt: "How do I switch model?",
    requiredSubstrings: ["/model"],
    forbiddenSubstrings: ["/workflow elastic"],
  },
  {
    id: "update-rollback",
    prompt: "How do I update Omega or roll back?",
    requiredSubstrings: ["omega update", "omega update rollback"],
    forbiddenSubstrings: [],
  },
];

function gradeChatSelfHelpResponse(
  evalCase: SelfHelpEvalCase,
  responseText: string,
): {
  readonly pass: boolean;
  readonly missing: readonly string[];
  readonly forbiddenFound: readonly string[];
} {
  const lower = responseText.toLowerCase();
  const missing = evalCase.requiredSubstrings.filter(
    (token) => !lower.includes(token.toLowerCase()),
  );
  const forbiddenFound = evalCase.forbiddenSubstrings.filter((token) =>
    lower.includes(token.toLowerCase()),
  );
  return {
    pass: missing.length === 0 && forbiddenFound.length === 0,
    missing,
    forbiddenFound,
  };
}

/**
 * Deterministic model that answers strictly from the `# Omega CLI self-help` section supplied in the
 * system instructions — if any command or theme name is absent from the system prompt, this model
 * cannot emit it and the eval fails.
 */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "object" && part !== null && "text" in part
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return "";
}

function createPromptGroundedSelfHelpProvider(id: string): ModelProvider {
  return functionModel({
    id,
    respond: (request: ModelRequest) => {
      const systemText = request.messages
        .filter((m) => m.role === "system")
        .map((m) => messageText(m.content))
        .join("\n");
      const marker = "# Omega CLI self-help";
      const start = systemText.indexOf(marker);
      const section = start >= 0 ? (systemText.slice(start).split("\n# ")[0] ?? "") : "";
      const userPrompt = messageText(request.messages.at(-1)?.content).toLowerCase();

      if (userPrompt.includes("theme")) {
        const hasThemeCmd = section.includes("/theme");
        const themes = DESIGNER_THEME_IDS.filter((name) => section.includes(name));
        return hasThemeCmd
          ? `Switch themes with /theme <name>. Built-in themes: ${themes.join(", ")}.`
          : "Check settings/Appearance to change themes.";
      }
      if (userPrompt.includes("model")) {
        const hasModelCmd = section.includes("/model");
        return hasModelCmd
          ? "Use /model to switch models or providers (or restart with omega chat --model <provider:model>)."
          : "Use /workflow elastic to change behavior.";
      }
      if (userPrompt.includes("update") || userPrompt.includes("roll back")) {
        const hasUpdate = section.includes("omega update");
        const hasRollback = section.includes("omega update rollback");
        return hasUpdate && hasRollback
          ? "Run `omega update` to update Omega and `omega update rollback` to roll back."
          : "Reinstall Omega manually.";
      }
      return section;
    },
  });
}

describe("chat self-help operating instructions & eval harness", () => {
  it("builds the self-help block from the active command registry and all 7 designer themes", () => {
    const block = omegaCliSelfHelpBlock();
    const paletteTokens = new Set(CHAT_COMMAND_PALETTE.map(([name]) => name.split(/\s+/u, 1)[0]));

    expect(block).toContain("/theme <name>");
    expect(block).toContain("/model");
    expect(block).toContain("omega update");
    expect(block).toContain("omega update rollback");

    expect(DESIGNER_THEME_IDS).toHaveLength(7);
    for (const themeId of DESIGNER_THEME_IDS) {
      expect(block).toContain(themeId);
    }

    const slashMentions = [...block.matchAll(/`(\/[a-z-]+)`/gu)]
      .map((match) => match[1])
      .filter((token): token is string => token !== undefined);
    expect(slashMentions.length).toBeGreaterThanOrEqual(4);
    for (const token of slashMentions) {
      if (token === "/models") continue; // alias of /model
      expect(paletteTokens.has(token)).toBe(true);
    }
  });

  it("passes all 3 self-help eval cases through OmegaRuntime with a deterministic prompt-grounded stub model", async () => {
    const instructions = chatCapabilityOperatingInstructions([]);
    const modelId = "stub/prompt-grounded-self-help";
    const providers = new ProviderRegistry();
    providers.register(createPromptGroundedSelfHelpProvider(modelId));
    const runtime = new OmegaRuntime({ providers });
    const agent = {
      id: "self-help-eval-stub",
      name: "Omega Self-Help Eval",
      instructions,
      model: modelId,
    };

    for (const evalCase of CHAT_SELF_HELP_EVAL_CASES) {
      const result = await runtime.run(agent, { input: evalCase.prompt });
      const grade = gradeChatSelfHelpResponse(evalCase, messageText(result.content));
      expect(
        grade,
        `${modelId} failed case ${evalCase.id}: missing=${grade.missing.join(",")}`,
      ).toEqual({
        pass: true,
        missing: [],
        forbiddenFound: [],
      });
    }
  });
});

const LIVE_SELF_HELP_ENABLED =
  process.env.OMEGA_RUN_LIVE_SELF_HELP_EVAL === "1" &&
  typeof process.env.OPENROUTER_API_KEY === "string" &&
  process.env.OPENROUTER_API_KEY.trim().length > 0;

describe.runIf(LIVE_SELF_HELP_ENABLED)(
  "live chat self-help eval (gpt-4o-mini + frontier via OpenRouter)",
  () => {
    const models = [
      process.env.OMEGA_SELF_HELP_SMALL_MODEL ?? "openai/gpt-4o-mini",
      process.env.OMEGA_SELF_HELP_FRONTIER_MODEL ?? "anthropic/claude-sonnet-4-5",
    ];

    for (const model of models) {
      it(`${model} answers theme, model-switch, and update/rollback self-help accurately`, async () => {
        const instructions = chatCapabilityOperatingInstructions([]);
        const apiKey = (process.env.OPENROUTER_API_KEY ?? "").trim();
        for (const evalCase of CHAT_SELF_HELP_EVAL_CASES) {
          const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model,
              temperature: 0,
              max_tokens: 300,
              messages: [
                { role: "system", content: instructions },
                { role: "user", content: evalCase.prompt },
              ],
            }),
          });
          expect(response.ok, `OpenRouter HTTP ${response.status} for ${model}`).toBe(true);
          const payload = (await response.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const content = payload.choices?.[0]?.message?.content ?? "";
          const grade = gradeChatSelfHelpResponse(evalCase, content);
          expect(grade, `${model} (${evalCase.id}) output=${content}`).toEqual({
            pass: true,
            missing: [],
            forbiddenFound: [],
          });
        }
      }, 60_000);
    }
  },
);
