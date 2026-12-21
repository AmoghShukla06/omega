// @vitest-environment jsdom
// the thread view's Stop sheet opens with the stop/resume heading and one lead line that says what the two stops
// do, then the stop controls. The Studio owner's ruling for next-core-10 keeps Studio's Deploy dialog whole (DeployPanels.tsx):
// under omega serve for a project it is titled Deploy, shows the command that deploys the project, and keeps its own stop
// controls in this server's words, with no stop section. Under omega serve for a project the Stop sheet names this
// server (app/header-actions.ts serveOwnStop). Under omega dev the dialog is the deploy dialog alone.
// Unit interaction assertions against a mocked client in jsdom, not browser or live-server evidence.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => context,
  useOptionalConnection: () => context,
}));
vi.mock("../connection/ReconnectView.js", () => ({ ReconnectView: () => null }));
vi.mock("../add-model/useModelGate.js", async () => ({
  ModelGateContext: (await import("react")).createContext(null),
  useModelGate: () => ({ gate: { beforeSend: vi.fn() }, sheet: null }),
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({ decisions: [], project: { threads: {} } }),
}));
vi.mock("../changes/ChangesStatus.js", () => ({ ChangesStatus: () => null }));
vi.mock("../drift/DevStatus.js", () => ({ DevStatus: () => null }));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
vi.mock("../home/HomeScreen.js", () => ({ HomeScreen: () => null }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, vi.fn()] }));
vi.mock("../router/useScreen.js", () => ({ useScreen: () => screen }));
vi.mock("../theme/theme.js", () => ({
  useTheme: () => ({ choice: "system", resolved: "light", cycle: vi.fn() }),
}));
vi.mock("./EntryScreen.js", () => ({ EntryScreen: () => null }));
vi.mock("./Header.js", () => ({
  Header: ({ status }: { status: ReactNode }) => <header>{status}</header>,
}));
// The page-wide stop reader (deployment/DeploymentStopNotice.tsx, S6) reads the stop when the page connects, for
// the stopped notice where runs start (its own tests: deployment-stop-reader.test.tsx). These reads are the Stop control's
// and the dialog's own.
vi.mock("../deployment/DeploymentStopNotice.js", () => ({
  DeploymentStopReader: () => null,
  DeploymentStopNotice: () => null,
}));

const { App } = await import("./App.js");

/** The stop/resume section's lead: what the two stops do. */
const LEAD =
  "Stop new work refuses new runs and lets running turns finish. Emergency stop also stops running turns.";
/** The same lead under omega serve for a project, where Stop and Resume act on this server. */
const SERVE_OWN_LEAD =
  "Stop this server refuses new runs and lets running turns finish. Emergency stop also stops running turns.";
/** The stop controls' running line under omega serve for a project (Studio's Deploy dialog words). */
const SERVE_OWN_RUNNING =
  "This omega serve server is accepting new runs. Stop and Resume here act on this server, not on the project's local deployments.";
/** The served Deploy section's note. */
const SERVED_NOTE =
  "A running deployment cannot deploy itself: it has no Docker or control-plane credentials. Run omega deploy from your project.";
type StopState = { stopped: null | { at: string; by: string; cancelInFlight: boolean } };
const accepting: StopState = { stopped: null };
const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
let screen: unknown = { kind: "home" };
const send = vi.fn(async () => idle);
const getDeploymentStop = vi.fn<() => Promise<StopState>>();
function freshConnection() {
  const api = {
    send,
    getDeploymentStop,
    stopDeployment: vi.fn(),
    resumeDeployment: vi.fn(),
    listLocalDeployments: vi.fn(async () => []),
  };
  return {
    api,
    epoch: 1,
    gate: { kind: "ready" },
    info: {
      project: { name: "whole-project", source: "manifest", entries: 1, loadErrors: 0 },
      capabilities: [] as string[],
      server: { name: "omega serve", version: "test" },
    } as {
      project: { name: string };
      capabilities: string[];
      server?: { name: string; version: string };
    },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined,
  };
}
let context: {
  connection: ReturnType<typeof freshConnection>;
  gate: { kind: string };
  epoch: number;
  offerRefused: undefined;
};
let host: HTMLDivElement, root: Root;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const settle = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await vi.dynamicImportSettled();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
const buttons = (label: string) =>
  [...host.querySelectorAll("button")].filter((button) => button.textContent === label);
async function click(label: string) {
  const found = buttons(label);
  expect(
    found.map((button) => button.textContent),
    `one button named ${label}`,
  ).toEqual([label]);
  await act(async () => {
    found[0]!.click();
  });
  await settle();
}
async function mount() {
  await act(async () => {
    root.render(<App />);
  });
  await settle();
}
const dialog = () =>
  host.querySelector<HTMLElement>('.sheet-backdrop .sheet[role="dialog"][aria-modal="true"]');
const words = (node: Element | null | undefined) =>
  (node?.textContent ?? "").replace(/\s+/g, " ").trim();
/** The dialog's blocks in reading order: headings and paragraphs, each as its words. */
const blocks = () =>
  [...dialog()!.querySelectorAll("h2, h3, p")].map(
    (node) => `${node.tagName.toLowerCase()}: ${words(node)}`,
  );

beforeEach(() => {
  getDeploymentStop.mockReset();
  send.mockClear();
  screen = { kind: "home" };
  const connection = freshConnection();
  context = { connection, gate: connection.gate, epoch: connection.epoch, offerRefused: undefined };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("the Deploy dialog under omega serve for a project stays Studio's dialog; the Stop sheet has the stop section", () => {
  it("opens titled Deploy with the command that deploys the project and no stop/resume lead, and keeps the title id and focus on Close", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    await mount();
    await click("Deploy");
    expect(dialog(), "deploy dialog").not.toBeNull();
    expect(dialog()!.getAttribute("aria-labelledby")).toBe("deploy-title");
    const title = dialog()!.querySelector("h2");
    expect(title?.id).toBe("deploy-title");
    expect(words(title)).toBe("Deploy whole-project");
    expect(blocks().slice(0, 3)).toEqual([
      "h2: Deploy whole-project",
      "p: Deploys the whole project, as it is saved now.",
      "p: omega serve does not deploy this project. To deploy it, run omega deploy --local-docker in its folder.",
    ]);
    expect(words(dialog())).not.toContain(LEAD);
    expect(words(dialog())).not.toContain(SERVE_OWN_LEAD);
    expect(dialog()!.querySelector("h3")).toBeNull();
    // The sheet's cross is named Close (SheetClose).
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
  });

  it("keeps the dialog's own stop controls in this server's words, with no Emergency stop and no self-deploy note", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    await mount();
    await click("Deploy");
    await settle();
    expect(buttons("Stop this server")).toHaveLength(1);
    expect(buttons("Emergency stop")).toHaveLength(0);
    expect(buttons("Emergency stop this server")).toHaveLength(0);
    const text = words(dialog());
    expect(text).toContain(SERVE_OWN_RUNNING);
    expect(text).not.toContain(SERVED_NOTE);
    expect(send).not.toHaveBeenCalled();
  });

  it("gives the thread view's Stop sheet the stop/resume heading and lead, naming this server", async () => {
    getDeploymentStop.mockResolvedValue(accepting);
    screen = {
      kind: "graph",
      route: { kind: "thread" },
      entryId: "desk",
      thread: { id: "t1", name: "Is the report ready?", runs: [] },
    };
    await mount();
    await click("Stop");
    expect(blocks().slice(0, 3)).toEqual([
      "h2: Stop or resume this server",
      `p: ${SERVE_OWN_LEAD}`,
      `p: ${SERVE_OWN_RUNNING}`,
    ]);
  });

  it("under omega dev stays the deploy dialog alone: Deploy title, deploying words, no stop section", async () => {
    context.connection.info.server = { name: "omega dev", version: "test" };
    context.connection.info.capabilities = ["deploy"];
    await mount();
    await click("Deploy");
    expect(words(dialog()!.querySelector("h2#deploy-title"))).toBe("Deploy whole-project");
    expect(words(dialog())).toContain("Docker for this project. Deploys the whole project,");
    expect(words(dialog())).not.toContain("Stop or resume");
    expect(words(dialog())).not.toContain(LEAD);
    expect(dialog()!.querySelector("h3")).toBeNull();
    expect(getDeploymentStop).not.toHaveBeenCalled();
  });
});
