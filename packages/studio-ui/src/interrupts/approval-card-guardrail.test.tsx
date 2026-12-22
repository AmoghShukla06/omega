// @vitest-environment jsdom
// a guardrail the agent declares but no check enforces is shown as its own item on the approval card, not as
// raw JSON inside "What you are approving". Deterministic fixtures (the Tides "Policy approval" step), no server, no model.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { DecisionCard } from "./DecisionCard.js";
import { GUARDRAIL_DOCS_URL, splitUnenforcedGuardrails } from "./unenforced-guardrails.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const transport = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = {
    connection: {
      call: (request: (api: StudioClient) => unknown) =>
        request(transport as unknown as StudioClient),
    },
    epoch: 1,
    gate: { kind: "ready" },
  };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => ({
  useWaiting: () => ({ pending: [], known: {}, record: () => undefined }),
}));

const REASON =
  'No check enforces the "approval-for-external-actions" guardrail: attach one by id or set builtin.';
const unenforced = {
  guardrailId: "approval-for-external-actions",
  stage: "input",
  severity: "warn",
  action: "unenforced",
  reason: REASON,
};
const flagged = {
  guardrailId: "pii",
  stage: "output",
  severity: "warn",
  action: "flagged",
  reason: "Looks like an email address.",
};

const policy: StudioInterrupt = {
  runId: "run_1",
  threadId: "thread_1",
  entryId: "tides",
  workflowId: "tides",
  checkpointId: "cp",
  answerSchema: null,
  breakpoint: null,
  status: "pending",
  resolution: null,
  createdAt: "2026-12-14T02:38:15.180Z",
  updatedAt: "2026-12-14T02:38:15.180Z",
  expiresAt: null,
  id: "run_1:approval:policy",
  kind: "approval",
  nodeId: "policy",
  label: null,
  key: "policy",
  reason: "Check the draft before it is sent.",
  input: null,
  tool: null,
  decisions: ["approve", "reject"],
} as unknown as StudioInterrupt;
const viewWith = (output: unknown) =>
  ({
    steps: [
      { nodeId: "input", kind: "input", status: "succeeded", output: "Track delivery QC-101" },
      { nodeId: "draft", kind: "agent", status: "succeeded", output },
      { nodeId: "policy", kind: "approval", status: "waiting" },
    ],
  }) as unknown as StudioRunView;
const names: Record<string, string> = { draft: "Draft", policy: "Policy approval", input: "Input" };
const title = (id: string) => names[id] ?? id;

let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
  transport.send.mockReset();
});
async function mount(node: ReactElement): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}
const card = (view: StudioRunView) => (
  <DecisionCard
    interrupt={policy}
    asker="Policy approval"
    view={view}
    title={title}
    onDecided={() => undefined}
    onSelectNode={() => undefined}
    canOpenRecord={false}
    mayTakeFocus={() => false}
  />
);
const all = (element: HTMLElement, id: string) => [
  ...element.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const resolved = {
  interrupt: { ...policy, status: "resolved" },
  receipt: { id: "rc", actor: "local", at: policy.createdAt },
};

describe("an unenforced guardrail on the approval card", () => {
  it("keeps the raw guardrails out of what is being approved", async () => {
    const element = await mount(
      card(viewWith({ text: "Echo: Track delivery QC-101", guardrails: [unenforced] })),
    );
    const approving = element.querySelector<HTMLElement>('[data-testid="decision-approving"]')!;
    expect(approving.textContent).toContain("What you are approving (from Draft)");
    expect(approving.textContent).toContain("Echo: Track delivery QC-101");
    expect(approving.textContent).not.toContain("guardrail");
    expect(approving.textContent).not.toContain("unenforced");
  });

  it("shows a separate, labelled item with the rule id, the reason as text and a link to attach a check", async () => {
    const element = await mount(
      card(viewWith({ text: "Echo: Track delivery QC-101", guardrails: [unenforced] })),
    );
    const items = all(element, "decision-guardrail-unenforced");
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.querySelector(".field-label")?.textContent).toBe(
      "Rule declared but not enforced: approval-for-external-actions",
    );
    expect(item.querySelector('[data-testid="decision-guardrail-reason"]')?.textContent).toBe(
      REASON,
    );
    expect(item.querySelector("a")?.getAttribute("href")).toBe(GUARDRAIL_DOCS_URL);
    expect(element.querySelector('[data-testid="decision-approving"]')!.contains(item)).toBe(false);
  });

  it("keeps the raw JSON only inside a collapsed Show details", async () => {
    const element = await mount(
      card(viewWith({ text: "Echo: Track delivery QC-101", guardrails: [unenforced] })),
    );
    const details = all(element, "decision-guardrail-details");
    expect(details).toHaveLength(1);
    expect((details[0] as HTMLDetailsElement).open).toBe(false);
    expect(details[0]!.querySelector("summary")?.textContent).toBe("Show details");
    expect(details[0]!.querySelector("pre")?.textContent).toContain('"action": "unenforced"');
    const outside = element.textContent!.replace(details[0]!.textContent!, "");
    expect(outside).not.toContain('"guardrailId"');
  });

  it("leaves Approve and Reject deciding as before", async () => {
    transport.send.mockResolvedValue(resolved);
    const withRule = await mount(
      card(viewWith({ text: "Echo: Track delivery QC-101", guardrails: [unenforced] })),
    );
    await act(async () => {
      Simulate.submit(withRule.querySelector('[data-testid="decision-approve"]')!.closest("form")!);
    });
    await vi.waitFor(() => expect(transport.send).toHaveBeenCalledTimes(1));
    const approveWithRule = JSON.stringify(transport.send.mock.calls[0]);
    await act(async () => root!.unmount());
    host?.remove();
    root = undefined;
    transport.send.mockReset();
    transport.send.mockResolvedValue(resolved);
    const without = await mount(card(viewWith({ text: "Echo: Track delivery QC-101" })));
    await act(async () => {
      Simulate.submit(without.querySelector('[data-testid="decision-approve"]')!.closest("form")!);
    });
    await vi.waitFor(() => expect(transport.send).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(transport.send.mock.calls[0])).toBe(approveWithRule);
    expect(approveWithRule).not.toContain("guardrail");

    await act(async () => root!.unmount());
    host?.remove();
    root = undefined;
    transport.send.mockReset();
    transport.send.mockResolvedValue(resolved);
    const rejecting = await mount(
      card(viewWith({ text: "Echo: Track delivery QC-101", guardrails: [unenforced] })),
    );
    expect(all(rejecting, "decision-reject")).toHaveLength(1);
    expect(all(rejecting, "decision-approve")).toHaveLength(1);
  });

  it("changes nothing when the output has no guardrails", async () => {
    const element = await mount(card(viewWith({ text: "Echo: Track delivery QC-101" })));
    expect(all(element, "decision-guardrail-unenforced")).toHaveLength(0);
    expect(all(element, "decision-guardrail-details")).toHaveLength(0);
    expect(element.querySelector('[data-testid="decision-approving"]')?.textContent).toContain(
      "Echo: Track delivery QC-101",
    );
  });
});

describe("splitUnenforcedGuardrails", () => {
  it("keeps enforced results in the output and returns outputs without unenforced ones untouched", () => {
    const output = { text: "x", guardrails: [unenforced, flagged] };
    const split = splitUnenforcedGuardrails(output);
    expect(split.output).toEqual({ text: "x", guardrails: [flagged] });
    expect(split.unenforced.map((rule) => rule.id)).toEqual(["approval-for-external-actions"]);
    const plain = { text: "x", guardrails: [flagged] };
    expect(splitUnenforcedGuardrails(plain).output).toBe(plain);
    expect(splitUnenforcedGuardrails("text").output).toBe("text");
    expect(splitUnenforcedGuardrails(undefined).unenforced).toEqual([]);
  });
});
