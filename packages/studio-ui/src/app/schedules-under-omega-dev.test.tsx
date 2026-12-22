// README "Schedules (`src/schedules/`), when the page is served by `omega serve` or by `omega dev`" and "Under
// `omega dev` the header has the same Schedules". Unit render of App's header status through the existing hook harness;
// not browser evidence (e2e/dev-schedules.spec.ts is).
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { App } from "./App.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("../connection/ReconnectView.js", () => ({ ReconnectView: () => null }));
vi.mock("../add-model/useModelGate.js", async () => ({
  ModelGateContext: (await import("react")).createContext(null),
  useModelGate: () => ({ gate: { beforeSend: vi.fn() }, sheet: null })
}));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ decisions: [], project: { threads: {} } }) }));
vi.mock("../changes/ChangesStatus.js", () => ({ ChangesStatus: () => null }));
vi.mock("../drift/DevStatus.js", () => ({ DevStatus: () => null }));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map() }));
vi.mock("../home/HomeScreen.js", () => ({ HomeScreen: () => null }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, vi.fn()] }));
vi.mock("../router/useScreen.js", () => ({ useScreen: () => ({ kind: "home" }) }));
vi.mock("../theme/theme.js", () => ({ useTheme: () => ({ choice: "system", resolved: "light", cycle: vi.fn() }) }));
vi.mock("./EntryScreen.js", () => ({ EntryScreen: () => null }));
vi.mock("./Header.js", () => ({ Header: ({ status }: { status: ReactNode }) => <header>{status}</header> }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

type Props = { children?: ReactNode };
const send = vi.fn();
function connectionNamed(name: string) {
  const api = { send };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [] as string[], server: { name, version: "test" } },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof connectionNamed>; gate: { kind: string }; epoch: number };
let host: ActionHost | undefined;
function buttons(node: ReactNode, label: string): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    if (child.type === "button" && text(child) === label) found.push(child);
    found.push(...buttons(child.props.children, label));
  });
  return found;
}
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}
async function mountUnder(name: string) {
  const connection = connectionNamed(name);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
  host = new ActionHost(() => <App />);
  await host.settle();
}

beforeEach(() => { send.mockReset(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("Schedules in the header follows the server that serves the page", () => {
  it("offers Schedules under omega dev, and reads no schedules before it is pressed", async () => {
    await mountUnder("omega dev");
    expect(buttons(host!.tree, "Schedules"), "Under `omega dev` the header has the same Schedules").toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });
  it("still offers Schedules under omega serve", async () => {
    await mountUnder("omega serve");
    expect(buttons(host!.tree, "Schedules")).toHaveLength(1);
  });
});
