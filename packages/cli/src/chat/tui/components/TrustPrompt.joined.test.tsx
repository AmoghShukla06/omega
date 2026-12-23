import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectProviderLine } from "../../../connect/project-provider-boundary.js";
import type { DirectoryTrustInventory } from "../../directory-trust-inventory.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import { defaultTuiTheme } from "../theme.js";
import { TrustPrompt, type TrustPromptChoice } from "./TrustPrompt.js";

const PROVIDER = {
  id: "local",
  baseUrl: "https://models.example.test",
  variables: [],
  covered: true,
  digest: "d1",
};
const INVENTORY = {
  directory: "/work/repo",
  total: 1,
  groups: [
    {
      kind: "models",
      label: "models and providers",
      items: [projectProviderLine(PROVIDER)],
      full: true,
    },
  ],
  providers: [PROVIDER],
} as unknown as DirectoryTrustInventory;

const open: (() => void)[] = [];
afterEach(() => open.splice(0).forEach((close) => close()));

function card(columns: number, rows: number) {
  const onDecide = vi.fn<(choice: TrustPromptChoice) => void>();
  const view = render(
    <TrustPrompt
      theme={defaultTuiTheme}
      ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
      inventory={INVENTORY}
      columns={columns}
      rows={rows}
      onDecide={onDecide}
    />,
  );
  open.push(view.unmount);
  const press = async (keys: string): Promise<void> => {
    view.stdin.write(keys);
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  return { onDecide, press, frame: () => view.lastFrame() ?? "" };
}

describe("the trust card of a small window", () => {
  it.each([
    [80, 16, false],
    [40, 17, false],
    [80, 24, true],
  ])(
    "at %sx%s an answer covers a provider only if the card drew it",
    async (columns, rows, drawn) => {
      const { onDecide, press, frame } = card(columns, rows);
      await press("");
      expect(frame().includes(PROVIDER.baseUrl)).toBe(drawn);
      await press("\r");
      expect(onDecide).toHaveBeenCalledTimes(1);
      const choice = onDecide.mock.calls[0]![0];
      expect(choice).toMatchObject({ kind: "decide", decision: "trusted" });
      expect("providers" in choice ? choice.providers : []).toEqual(drawn ? [PROVIDER] : []);
    },
  );

  it.each([80, 40])(
    "says at %s columns which key shows what the folder loads, while it does",
    async (columns) => {
      const { press, frame } = card(columns, 16);
      await press("");
      expect(frame()).toContain("Trust · Run reduced · p: what it loads");
      await press("s");
      expect(frame()).toContain("Trust · Run reduced");
      expect(frame()).not.toContain("p: what it loads");
    },
  );
});
