// @vitest-environment jsdom
// While the Evaluators list is read, skeleton rows (hidden from assistive technology) hold the list's place and a polite
// live region is present and empty; when the read ends, the region says how many evaluators arrived.
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEvaluatorVersion } from "@omega/studio-protocol/client";
import { EvaluatorsSheet } from "./EvaluatorsSheet.js";
import { EvaluatorsShell, evaluatorsLoaded } from "./evaluators-frame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (name: string): StudioEvaluatorVersion => ({
  name,
  version: 1,
  createdAt: "2026-11-16T00:00:00Z",
  judge: { kind: "workflow.status", params: { status: "succeeded" } },
});
const h: { release: (rows: readonly StudioEvaluatorVersion[]) => void } = {
  release: () => undefined,
};
const pending = new Promise<never>(() => undefined);
const api = {
  entry: () => pending,
  experiments: () => pending,
  evaluators: {
    list: () =>
      new Promise((resolve) => {
        h.release = (rows) => resolve({ evaluators: rows, total: rows.length });
      }),
    getVersion: () => pending,
  },
};
const connection = {
  call: <T,>(work: (client: typeof api) => Promise<T>) => work(api),
  info: undefined,
};
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
}));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));

const mounted: (() => void)[] = [];
beforeEach(() => {
  h.release = () => undefined;
});
afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
});
async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(element);
  });
  mounted.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}
const announce = (host: HTMLElement) =>
  host.querySelector<HTMLElement>('[data-testid="evaluators-announce"]');
const skeletons = (host: HTMLElement) => [
  ...host.querySelectorAll(".preset-list > li.evaluator-row.evaluator-skeleton"),
];

describe("Evaluators list loading", () => {
  it("words the count", () => {
    expect([0, 1, 3, 12].map(evaluatorsLoaded)).toEqual([
      "No evaluators",
      "1 evaluator loaded",
      "3 evaluators loaded",
      "12 evaluators loaded",
    ]);
  });

  it.each([
    { rows: ["release-check"], said: "1 evaluator loaded" },
    { rows: ["latency-check", "release-check", "tone-check"], said: "3 evaluators loaded" },
    { rows: [], said: "No evaluators" },
  ])(
    'holds skeleton rows and an empty polite region, then says "$said"',
    async ({ rows, said }) => {
      const host = await mount(<EvaluatorsSheet entryId="entry" close={() => undefined} />);
      const region = announce(host);
      expect(region?.getAttribute("role")).toBe("status");
      expect(region?.getAttribute("aria-live")).toBe("polite");
      expect(region?.textContent).toBe("");
      expect(skeletons(host).length).toBeGreaterThan(0);
      expect(skeletons(host).every((item) => item.getAttribute("aria-hidden") === "true")).toBe(
        true,
      );
      expect(host.querySelector('[role="status"]')?.textContent).toBe("Loading evaluators…");

      await act(async () => {
        h.release(rows.map(row));
      });
      expect(announce(host), "the same region carries the words").toBe(region);
      expect(region?.textContent).toBe(said);
      expect(skeletons(host)).toEqual([]);
      expect(host.querySelectorAll(".preset-list > li.evaluator-row")).toHaveLength(rows.length);
      expect(host.textContent).not.toContain("Loading evaluators…");
    },
  );

  it("shows the same skeleton rows in the chunk's shell, and none when the chunk did not load", async () => {
    const loading = await mount(<EvaluatorsShell close={() => undefined} failed={false} />);
    expect(skeletons(loading).length).toBeGreaterThan(0);
    expect(announce(loading)?.textContent).toBe("");
    const failed = await mount(<EvaluatorsShell close={() => undefined} failed />);
    expect(skeletons(failed)).toEqual([]);
  });
});
