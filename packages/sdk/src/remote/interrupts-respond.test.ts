// interrupts.resolve and resolveMany send a respond decision (with its `response`) and an approval's `edits`
// exactly as given; the server checks decision semantics (fetch stub, no network). The SDK passes bodies through, so the
// runtime assertions hold on BASE as well; the typed fixtures (`satisfies`, the decision list) compile only with
// `respond` in RemoteInterruptDecision and `response` in RemoteInterruptResolveRequest.
import { describe, expect, it } from "vitest";
import { connect, type RemoteInterruptDecision, type RemoteInterruptResolveRequest } from "./index.js";

const BASE = "https://agent.example/team";

function fixture() {
  const calls: Array<{ url: string; body: unknown }> = [];
  const client = connect(BASE, { token: "test-token", fetch: async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    const answer = url.endsWith("/interrupts/resolve") ? { receipts: [{ id: "receipt-1" }] } : { interrupt: {}, receipt: {}, run: {} };
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  } });
  return { calls, client };
}

const RESPOND = { decision: "respond", response: "Use the blue-green script instead.", reason: "Wrong script" } satisfies RemoteInterruptResolveRequest;
const EDIT = { decision: "approve", edits: { version: "2.0.1" } } satisfies RemoteInterruptResolveRequest;
const DECISIONS: readonly RemoteInterruptDecision[] = ["approve", "reject", "answer", "continue", "respond"];

describe("interrupts respond and approval edits", () => {
  it("resolve posts the respond body and the edit body as given", async () => {
    const { calls, client } = fixture();
    await client.interrupts.resolve("approval-1", RESPOND);
    await client.interrupts.resolve("approval-1", EDIT);
    expect(calls).toEqual([
      { url: `${BASE}/studio/v1/interrupts/approval-1/resolve`, body: RESPOND },
      { url: `${BASE}/studio/v1/interrupts/approval-1/resolve`, body: EDIT }
    ]);
  });

  it("resolveMany posts respond items as given in one batch", async () => {
    const { calls, client } = fixture();
    const items = [{ interruptId: "a", ...RESPOND }, { interruptId: "b", ...EDIT }];
    await client.interrupts.resolveMany(items);
    expect(calls).toEqual([{ url: `${BASE}/studio/v1/interrupts/resolve`, body: { resolutions: items } }]);
    expect(DECISIONS).toContain("respond");
  });
});
