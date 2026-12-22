// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerBar } from "./ComposerBar.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const callerMock = vi.hoisted(() => ({ refusal: null as string | null }));
vi.mock("../connection/caller-may.js", () => ({
  useCallerRefusal: () => callerMock.refusal,
}));

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  callerMock.refusal = null;
});

function mount(element: React.ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}

describe("ComposerBar pause bar Edit state and fork", () => {
  it("renders Edit state and fork on the pause bar and invokes onEditStateAndFork on click", () => {
    const onCancel = vi.fn();
    const onContinue = vi.fn();
    const onEditStateAndFork = vi.fn();
    const page = mount(
      <ComposerBar
        agent="Support Agent"
        phase={{ kind: "paused", before: "Review" }}
        onCancel={onCancel}
        onContinue={onContinue}
        onEditStateAndFork={onEditStateAndFork}
        busy={false}
        problem={undefined}
      />,
    );

    const button = page.querySelector<HTMLButtonElement>('[data-testid="run-edit-state-fork"]');
    expect(button).not.toBeNull();
    expect(button!.textContent).toBe("Edit state and fork");
    expect(button!.disabled).toBe(false);

    act(() => button!.click());
    expect(onEditStateAndFork).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("disables Edit state and fork while busy and respects caller refusal on bridged pauses", () => {
    const onEditStateAndFork = vi.fn();
    const busyPage = mount(
      <ComposerBar
        agent="Support Agent"
        phase={{ kind: "paused", before: "Review" }}
        onCancel={vi.fn()}
        onContinue={vi.fn()}
        onEditStateAndFork={onEditStateAndFork}
        busy={true}
        problem={undefined}
      />,
    );
    const busyButton = busyPage.querySelector<HTMLButtonElement>(
      '[data-testid="run-edit-state-fork"]',
    );
    expect(busyButton?.disabled).toBe(true);

    act(() => root?.unmount());
    host?.remove();
    callerMock.refusal = "Your role cannot run this agent.";
    const refusedPage = mount(
      <ComposerBar
        agent="Support Agent"
        phase={{ kind: "paused", before: "Tools", bridged: true }}
        onCancel={vi.fn()}
        onContinue={vi.fn()}
        onEditStateAndFork={onEditStateAndFork}
        busy={false}
        problem={undefined}
      />,
    );
    const refusedButton = refusedPage.querySelector<HTMLButtonElement>(
      '[data-testid="run-edit-state-fork"]',
    );
    expect(refusedButton?.getAttribute("data-refused")).toBe("true");
    expect(refusedButton?.getAttribute("aria-disabled")).toBe("true");
    act(() => refusedButton!.click());
    expect(onEditStateAndFork).not.toHaveBeenCalled();
  });
});
