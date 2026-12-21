// POST /studio/v1/runs/{runId}/steer on a served Planner/Reviewer ask (step 4): an asked Reviewer run, its tool held open, takes
// a steer at its next tool boundary and the answer names the step; once the run settles the same steer is not delivered and the
// answer carries the command that sends it again. Deterministic: scripted functionModel, in-process Studio serve.
import { afterEach, expect, it } from "vitest";
import { askCall, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const until = async <T>(read: () => Promise<T | undefined>): Promise<T> => {
  for (let i = 0; i < 400; i += 1) { const found = await read(); if (found !== undefined) return found; await new Promise((resolve) => setTimeout(resolve, 25)); }
  throw new Error("timed out waiting");
};

async function serveHeldReviewer() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const s = await serveAsk({
    peers: [{ id: "reviewer", name: "Reviewer" }],
    holdProbe: held,
    askAgents: { timeoutMs: 20_000 },
    script: {
      concierge: (request) => toolTurns(request).length === 0 ? askCall({ agent: "reviewer", request: "Review section 3.", wait: "answer" }) : "Reviewed.",
      reviewer: (request) => toolTurns(request).length === 0
        ? { content: "", toolCalls: [{ id: "probe-1", name: "tenancy_probe", arguments: {} }] } : "Looked at the steer."
    }
  });
  cleanups.push(async () => { release(); await s.close(); });
  const thread = await s.client.createThread({ entryId: "concierge" });
  const turn = s.client.sendChatMessage(thread.id, { message: "Plan the review." });
  const childId = await until(async () => {
    for (const run of (await s.client.listRuns()).runs) {
      const child = (await s.devStore.askedRuns?.children(run.id))?.[0];
      if (child !== undefined) return child.id;
    }
    return undefined;
  });
  const parentId = (await s.client.listRuns()).runs[0]!.id;
  return { s, release, turn, childId, parentId };
}

it("steers an asked Reviewer run whose tool is held open: delivered at step 2, then not delivered once it settled", async () => {
  const { s, release, turn, childId } = await serveHeldReviewer();
  const steering = s.client.steer(childId, "Look at section 4 first.");
  await new Promise((resolve) => setTimeout(resolve, 200));
  release();
  const delivered = await steering;
  expect(delivered).toEqual({ runId: childId, status: "delivered", agent: { id: "reviewer", name: "Reviewer" }, step: 2, afterTool: "tenancy_probe",
    receipt: "Steer delivered to Reviewer at step 2" });
  expect((await turn).status).toBe("succeeded");
  const second = s.requestsOf("reviewer")[1]!;
  expect(second.messages.some((m) => m.role === "user" && typeof m.content === "string" && /^\[steer from [^\]]+\] Look at section 4 first\.$/.test(m.content))).toBe(true);

  const late = await s.client.steer(childId, "Too late.");
  expect(late).toMatchObject({ runId: childId, status: "not_delivered", reason: "finished_first", agent: { id: "reviewer", name: "Reviewer" },
    receipt: "Not delivered: Reviewer finished first. Resend:" });
  // 88383ed0fd: the route sees Studio's own listener behind omega serve, so its resend names no server; the client adds the
  // address it reached (runs-steer.test.ts pins `--server ${f.url} --token-file ${f.tokenFile}` on the printed line).
  expect(late.status === "not_delivered" ? late.resend : "").toMatch(/^omega runs steer run_\S+ "Too late\."$/);
});

it("steers the asking run too: delivered after its ask_agent call, then not delivered once it settled", async () => {
  const { s, release, turn, parentId } = await serveHeldReviewer();
  const steering = s.client.steer(parentId, "Keep it short.");
  await new Promise((resolve) => setTimeout(resolve, 200));
  release();
  expect(await steering).toEqual({ runId: parentId, status: "delivered", agent: { id: "concierge", name: "Concierge" }, step: 2, afterTool: "ask_agent",
    receipt: "Steer delivered to Concierge at step 2" });
  expect((await turn).status).toBe("succeeded");
  expect(await s.client.steer(parentId, "Too late.")).toMatchObject({ runId: parentId, status: "not_delivered", reason: "finished_first",
    receipt: expect.stringMatching(/^Not delivered: \S+ finished first\. Resend:$/) });
});

it("answers 404 for an unknown run and 400 for a body that is not exactly a message", async () => {
  const { s, release } = await serveHeldReviewer();
  release();
  await expect(s.client.steer("run_00000000-0000-4000-8000-000000000000", "hi")).rejects.toMatchObject({ status: 404, code: "not_found" });
  const post = (body: unknown) => fetch(`http://${s.upstream.host}:${s.upstream.port}/studio/v1/runs/run_x/steer`, {
    method: "POST", headers: { authorization: `Bearer ${s.upstream.token}`, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  expect((await post({ message: "hi", actor: "root" })).status).toBe(400);
  expect((await post({ message: "" })).status).toBe(400);
});
