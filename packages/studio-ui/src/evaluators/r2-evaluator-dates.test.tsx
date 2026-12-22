// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  StudioClient,
  type StudioEntry,
  type StudioEvaluatorVersion,
} from "@omega/studio-protocol/client";
import { EvaluatorsSheet } from "./EvaluatorsSheet.js";

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(read: (client: StudioClient) => Promise<T>) => read(api) };
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
}));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));

const entry: StudioEntry = {
  id: "tree",
  label: "Release check",
  kind: "workflow",
  source: { module: "./entry.ts", export: "default" },
  status: "ready",
  loadError: null,
  runnable: true,
  default: true,
  fingerprint: "sha256:fixture",
};
const today: StudioEvaluatorVersion = {
  name: "morning-check",
  version: 1,
  createdAt: new Date(2026, 10, 28, 6, 41).toISOString(),
  judge: { kind: "workflow.status" },
};
const older: StudioEvaluatorVersion = {
  ...today,
  name: "release-check",
  createdAt: new Date(2026, 10, 20, 10).toISOString(),
};
let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function expectTime(time: HTMLTimeElement | null | undefined, text: string, iso: string) {
  expect.soft(time?.textContent, "visible timestamp").toBe(text);
  expect.soft(time?.dateTime, "machine-readable timestamp").toBe(iso);
  expect.soft(time?.title, "full timestamp tooltip").toBe(iso);
}

it("formats local creation times in list rows and version detail without losing the full timestamp", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 28, 12));
  vi.spyOn(api, "entry").mockResolvedValue(entry);
  vi.spyOn(api, "experiments").mockResolvedValue({
    protocol: "studio-experiments/1",
    experiments: [],
  });
  vi.spyOn(api.evaluators, "list").mockResolvedValue({ evaluators: [today, older], total: 2 });
  vi.spyOn(api.evaluators, "getVersion").mockImplementation(async (name) =>
    name === today.name ? today : older,
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<EvaluatorsSheet entryId="tree" close={() => undefined} />));

  const rows = host.querySelectorAll<HTMLButtonElement>('[data-testid="evaluator-choice"]');
  expect(rows).toHaveLength(2);
  const detail = () => host!.querySelector<HTMLTimeElement>('[aria-label="Evaluator detail"] time');
  expectTime(rows[0]!.querySelector("time"), "06:41 AM", today.createdAt);
  expectTime(rows[1]!.querySelector("time"), "Nov 20, 10:00 AM", older.createdAt);
  expectTime(detail(), "06:41 AM", today.createdAt);
  await act(async () => rows[1]!.click());
  expectTime(detail(), "Nov 20, 10:00 AM", older.createdAt);
});
