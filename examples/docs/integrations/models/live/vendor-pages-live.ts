// The live half of a model-vendor page (docs/public-docs/integrations/models/<vendor>.md). Each
// `<vendor>.live.test.ts` calls `defineVendorPageLive("<vendor>")`, which registers one test that runs the
// page's agent through `liveModelMatrix`: a vendor whose variables are not set, or that has no
// `OMEGA_LIVE_MATRIX=1` opt-in, is skipped with its reason in the test's name, so a skip never reads as a
// pass. The docs runner always skips it (`liveGate`), so CI never calls a vendor.
//
// A local server needs no key: it runs when something answers at its URL and serves a model; with
// `OMEGA_LIVE_RECORD=1` the test prints the answer and the usage so a page can quote them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chatCompletionsModel, runAgent, tool } from "@omega/core";
import { createLiveModel, liveModelMatrix, type LiveVendorProfile } from "@omega/core/testing";

interface Facts {
  slug: string;
  id: string;
  name: string;
  kind: "hosted" | "local";
  model: string;
  modelName: string;
  needs: string[];
  urlEnv: string[];
  baseUrl?: string;
  textOnly?: boolean;
  textOnlyExample?: { agentName: string; instructions: string; prompt: string };
}
const FACTS = JSON.parse(readFileSync(new URL("./vendor-pages.facts.json", import.meta.url), "utf8")) as { vendors: Facts[] };

/** Variables of a vendor: every one of `needs`, where `A or B` means either name satisfies it. */
const groups = (needs: string[]): string[][] => {
  let combos: string[][] = [[]];
  for (const need of needs) combos = combos.flatMap((combo) => need.split(" or ").map((name) => [...combo, name]));
  return combos;
};

// Each call of the add tool, so a test can tell "a tool call, then an answer" from a model that did the sum in its
// head (a 0.5B local model answers 27 + 15 without calling it; the answer alone would read as a pass).
const added: Array<{ a: number; b: number }> = [];
const add = tool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: { a: "number", b: "number" },
  execute: ({ a, b }: { a: number; b: number }) => {
    added.push({ a, b });
    return { sum: a + b };
  }
});

const inRunner = () => (globalThis as Record<symbol, unknown>)[Symbol.for("omega.docs.snippetRunner")] === true;

export function defineVendorPageLive(slug: string): void {
  const facts = FACTS.vendors.find((entry) => entry.slug === slug);
  assert.ok(facts, `no vendor page named ${slug}`);
  if (facts.kind === "local") return defineLocal(facts);
  const profile: LiveVendorProfile = {
    vendor: facts.id,
    aliases: [],
    defaultModel: facts.modelName,
    env: groups(facts.needs),
    billed: true,
    id: (model) => `${facts.id}:${model}`,
    build: ({ model, env, fetch }) => createLiveModel(`${facts.id}:${model}`, { env, ...(fetch !== undefined ? { fetch } : {}) })
  };
  const [entry] = liveModelMatrix({ table: [profile], vendors: [facts.id], requireOptIn: true, maxCalls: 3 });
  const skip = inRunner() ? "the docs runner never calls a vendor" : entry!.available ? false : `KEY-PENDING: ${entry!.reason}`;
  test(
    facts.textOnly
      ? `${facts.name} live: a streaming text answer (${entry!.title})`
      : `${facts.name} live: a tool call, then an answer (${entry!.title})`,
    { skip, timeout: 120_000 },
    async () => {
      if (facts.textOnly && facts.textOnlyExample) {
        const result = await runAgent(
          { name: facts.textOnlyExample.agentName, instructions: facts.textOnlyExample.instructions, model: entry!.model },
          facts.textOnlyExample.prompt,
          { providers: [entry!.createModel()] }
        );
        if (process.env.OMEGA_LIVE_RECORD === "1") console.info(JSON.stringify({ vendor: facts.id, model: entry!.model, content: result.content, usage: result.usage, toolCalls: 0 }));
        assert.ok(typeof result.content === "string" && result.content.trim().length > 0, "the model returned a non-empty answer");
        return;
      }
      added.length = 0;
      const result = await runAgent(
        { name: "Adder", instructions: "Call add once, then answer with the sum in one sentence.", model: entry!.model, tools: [add] },
        "What is 27 + 15? Use the add tool.",
        { providers: [entry!.createModel()] }
      );
      if (process.env.OMEGA_LIVE_RECORD === "1") console.info(JSON.stringify({ vendor: facts.id, model: entry!.model, content: result.content, usage: result.usage, toolCalls: added.length }));
      assert.deepEqual(added, [{ a: 27, b: 15 }], "the model called add once with 27 and 15");
      assert.match(JSON.stringify(result.content), /42/);
    }
  );
}

function defineLocal(facts: Facts): void {
  const urlEnv = facts.urlEnv[0]!;
  const baseUrl = (process.env[urlEnv] ?? facts.baseUrl!).replace(/\/+$/, "");
  const modelEnv = `OMEGA_LIVE_MODEL_${facts.id.toUpperCase().replace(/-/g, "_")}`;
  const model = process.env[modelEnv] ?? facts.modelName;
  test(`${facts.name} live: a tool call, then an answer (${baseUrl}, ${model})`, { skip: inRunner() ? "the docs runner never calls a server" : false, timeout: 300_000 }, async (t) => {
    let reason: string | undefined;
    try {
      const response = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1500) });
      reason = response.ok ? undefined : `GET ${baseUrl}/models returned ${response.status}`;
    } catch {
      reason = `no server answered at ${baseUrl}`;
    }
    if (reason !== undefined) return t.skip(`KEY-PENDING (no server): ${reason}`);
    const local = chatCompletionsModel({ id: facts.id, baseUrl, model, apiKey: "", timeoutMs: 240_000 });
    added.length = 0;
    const result = await runAgent(
      { name: "Adder", instructions: "Call add once, then answer with the sum in one sentence.", model: local.id, tools: [add] },
      "What is 27 + 15? Use the add tool.",
      { providers: [local] }
    );
    if (process.env.OMEGA_LIVE_RECORD === "1") console.info(JSON.stringify({ vendor: facts.id, model, content: result.content, usage: result.usage, toolCalls: added.length }));
    assert.deepEqual(added, [{ a: 27, b: 15 }], "the model called add once with 27 and 15");
    assert.match(JSON.stringify(result.content), /42/);
  });
}
