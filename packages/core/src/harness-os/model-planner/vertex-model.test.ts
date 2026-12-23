import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { ModelProvider, ModelRequest, ModelResponse } from "../../types.js";
import { createVertexPlannerModel } from "./vertex-model.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SA = { client_email: "planner@example.iam.gserviceaccount.com", private_key: "unused", project_id: "proj-from-sa" } as never;

function capture(response: ModelResponse | Error = { content: "ok" }) {
  const seen: { requests: ModelRequest[]; factory: Array<Record<string, unknown>> } = { requests: [], factory: [] };
  const providerFactory = (o: Record<string, unknown>): ModelProvider => {
    seen.factory.push(o);
    return {
      id: "vertex-gemini-fixture",
      supports: ["text"],
      async generate(request) {
        seen.requests.push(request);
        if (response instanceof Error) throw response;
        return response;
      }
    };
  };
  return { seen, providerFactory: providerFactory as never };
}

describe("vertex planner model: construction", () => {
  it("resolves project from option, then env, then the service account; location and model default to the house values", () => {
    const a = capture();
    createVertexPlannerModel({ serviceAccount: SA, providerFactory: a.providerFactory, env: {} });
    expect(a.seen.factory[0]).toMatchObject({ project: "proj-from-sa", location: "global", model: "gemini-3.5-flash" });
    const b = capture();
    createVertexPlannerModel({ serviceAccount: SA, providerFactory: b.providerFactory, env: { GOOGLE_CLOUD_PROJECT: "env-proj", GOOGLE_CLOUD_LOCATION: "us-east5" } });
    expect(b.seen.factory[0]).toMatchObject({ project: "env-proj", location: "us-east5" });
    const c = capture();
    createVertexPlannerModel({ serviceAccount: SA, project: "opt-proj", location: "eu", model: "gemini-x", providerFactory: c.providerFactory, env: { GOOGLE_CLOUD_PROJECT: "env-proj" } });
    expect(c.seen.factory[0]).toMatchObject({ project: "opt-proj", location: "eu", model: "gemini-x" });
    const d = capture();
    createVertexPlannerModel({ serviceAccount: SA, providerFactory: d.providerFactory, env: { GOOGLE_CLOUD_LOCATION: "" } });
    expect(d.seen.factory[0]).toMatchObject({ location: "global" });
  });

  it("refuses with no service account, an unreadable one, or no project at all", () => {
    expect(() => createVertexPlannerModel({ env: {} })).toThrow(/no service account/u);
    expect(() => createVertexPlannerModel({ env: { OMEGA_VERTEX_CREDS: "/nonexistent/creds.json" } })).toThrow(/no service account/u);
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-vertex-planner-"));
    dirs.push(dir);
    const broken = path.join(dir, "broken.json");
    writeFileSync(broken, "{not json");
    expect(() => createVertexPlannerModel({ serviceAccountPath: broken, env: {} })).toThrow(/no service account/u);
    const noProject = path.join(dir, "noproject.json");
    writeFileSync(noProject, JSON.stringify({ client_email: "x", private_key: "y" }));
    expect(() => createVertexPlannerModel({ serviceAccountPath: noProject, env: {}, providerFactory: capture().providerFactory })).toThrow(/no GCP project/u);
  });

  it("reads the service account from the env var chain in order of precedence", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-vertex-planner-"));
    dirs.push(dir);
    const first = path.join(dir, "first.json");
    const second = path.join(dir, "second.json");
    writeFileSync(first, JSON.stringify({ client_email: "a", private_key: "k", project_id: "first-proj" }));
    writeFileSync(second, JSON.stringify({ client_email: "b", private_key: "k", project_id: "second-proj" }));
    const a = capture();
    createVertexPlannerModel({ providerFactory: a.providerFactory, env: { OMEGA_VERTEX_CREDS: first, GOOGLE_APPLICATION_CREDENTIALS: second } });
    expect(a.seen.factory[0]!["project"]).toBe("first-proj");
    const b = capture();
    createVertexPlannerModel({ providerFactory: b.providerFactory, env: { GOOGLE_APPLICATION_CREDENTIALS: second } });
    expect(b.seen.factory[0]!["project"]).toBe("second-proj");
  });
});

describe("vertex planner model: one single-shot generate", () => {
  it("sends the system prompt as a system message, no tools, temperature 0, and the caller's signal", async () => {
    const c = capture({ content: "plan text", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    const model = createVertexPlannerModel({ serviceAccount: SA, providerFactory: c.providerFactory, env: {} });
    const controller = new AbortController();
    const reply = await model.generate({ system: "You plan.", user: "Plan this." }, { signal: controller.signal });
    expect(reply).toEqual({ text: "plan text", usage: { tokens: 15 } });
    const request = c.seen.requests[0]!;
    expect(request.messages).toEqual([{ role: "system", content: "You plan." }, { role: "user", content: "Plan this." }]);
    expect(request.tools).toEqual([]);
    expect(request.temperature).toBe(0);
    expect(request.signal).toBe(controller.signal);
    expect(request.agent.instructions).toBe("You plan.");
    expect(model.id).toBe("vertex-gemini-fixture");
  });

  it("joins text parts, drops non-text parts, and sums components including reasoning tokens when no total is reported", async () => {
    const c = capture({
      content: [{ type: "text", text: "a" }, { type: "image", mediaType: "image/png", data: "x" }, { type: "text", text: "b" }] as never,
      usage: { inputTokens: 3, outputTokens: 4, reasoningTokens: 5 }
    });
    const reply = await createVertexPlannerModel({ serviceAccount: SA, providerFactory: c.providerFactory, env: {}, id: "custom-id" }).generate({ system: "s", user: "u" });
    expect(reply.text).toBe("ab");
    expect(reply.usage).toEqual({ tokens: 12 });
  });

  it("omits usage when the provider reports none, and propagates a provider failure", async () => {
    const none = createVertexPlannerModel({ serviceAccount: SA, providerFactory: capture({ content: "x" }).providerFactory, env: {} });
    expect(await none.generate({ system: "s", user: "u" })).toEqual({ text: "x" });
    const empty = createVertexPlannerModel({ serviceAccount: SA, providerFactory: capture({ content: "x", usage: {} }).providerFactory, env: {} });
    expect((await empty.generate({ system: "s", user: "u" })).usage).toBeUndefined();
    const failing = createVertexPlannerModel({ serviceAccount: SA, providerFactory: capture(new Error("vertex 429")).providerFactory, env: {} });
    await expect(failing.generate({ system: "s", user: "u" })).rejects.toThrow("vertex 429");
  });
});

const credsPath = process.env["OMEGA_VERTEX_CREDS"];
describe.skipIf(credsPath === undefined || credsPath.length === 0)("vertex planner model: LIVE Vertex Gemini", () => {
  it("answers a single-shot planning prompt through the real provider and reports billable usage", async () => {
    const model = createVertexPlannerModel({});
    const reply = await model.generate({
      system: "You are a terse planner. Reply with one JSON object and nothing else.",
      user: 'Return {"step":"verify","n":7}.'
    });
    const parsed = JSON.parse(reply.text.replace(/^```(?:json)?\s*|\s*```$/gu, "").trim()) as { step?: string; n?: number };
    expect(parsed).toEqual({ step: "verify", n: 7 });
    expect(reply.usage?.tokens).toBeGreaterThan(0);
  }, 120_000);
});

describe.skipIf(credsPath !== undefined && credsPath.length > 0)("vertex planner model: LIVE (skipped)", () => {
  it("reports loudly that no live Vertex call was made", () => {
    // eslint-disable-next-line no-console
    console.warn("[vertex-model] LIVE VERTEX PROOF SKIPPED: OMEGA_VERTEX_CREDS is not set.");
    expect(credsPath ?? "").toBe("");
  });
});
