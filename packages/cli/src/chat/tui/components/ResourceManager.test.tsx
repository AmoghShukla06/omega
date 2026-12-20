import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import {
  ResourceManager,
  filterResourceManagerItems,
  resourceManagerKeyAction,
  type ResourceManagerTab,
} from "./ResourceManager.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const tabs: readonly ResourceManagerTab[] = [
  {
    id: "agents",
    label: "agents",
    items: [{ id: "researcher", label: "Researcher", detail: "searches and compares" }],
  },
  {
    id: "schedules",
    label: "schedules",
    canDelete: true,
    items: [{ id: "task-1", label: "task-1", detail: "in 5m — check inbox", status: "pending" }],
  },
  { id: "memory", label: "memory", items: [] },
];

describe("ResourceManager", () => {
  it("filters by the visible label, detail, status, or id", () => {
    expect(filterResourceManagerItems(tabs[1]!.items, "inbox")).toHaveLength(1);
    expect(filterResourceManagerItems(tabs[1]!.items, "pending")).toHaveLength(1);
    expect(filterResourceManagerItems(tabs[1]!.items, "missing")).toHaveLength(0);
  });

  it("uses one key grammar for navigation, opening, deletion, and closing", () => {
    expect(resourceManagerKeyAction("", { downArrow: true })).toEqual({ kind: "move", delta: 1 });
    expect(resourceManagerKeyAction("", { rightArrow: true })).toEqual({ kind: "tab", delta: 1 });
    expect(resourceManagerKeyAction("o", {})).toEqual({ kind: "open" });
    expect(resourceManagerKeyAction("c", {})).toEqual({ kind: "create" });
    expect(resourceManagerKeyAction("e", {})).toEqual({ kind: "edit" });
    expect(resourceManagerKeyAction("d", {})).toEqual({ kind: "delete" });
    expect(resourceManagerKeyAction("", { escape: true })).toEqual({ kind: "cancel" });
  });

  it("renders the shared tabs and opens the selected row", async () => {
    const onAction = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <ResourceManager
        theme={defaultTuiTheme}
        tabs={tabs}
        columns={100}
        rows={24}
        onAction={onAction}
        onClose={onClose}
      />,
    );
    expect(view.lastFrame() ?? "").toContain("manage your Omega");
    expect(view.lastFrame() ?? "").toContain("[agents]");
    expect(view.lastFrame() ?? "").toContain("Researcher");

    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("agents", tabs[0]!.items[0], "open"),
    );
  });

  it("requires a second delete keypress before cancelling a schedule", async () => {
    const onAction = vi.fn();
    const view = render(
      <ResourceManager
        theme={defaultTuiTheme}
        tabs={tabs}
        columns={100}
        rows={24}
        onAction={onAction}
        onClose={() => {}}
      />,
    );
    view.stdin.write("\x1b[C"); // right arrow → schedules
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("[schedules]"));
    view.stdin.write("d");
    expect(onAction).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("press d again to cancel"));
    view.stdin.write("d");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("schedules", tabs[1]!.items[0], "delete"),
    );
  });
});
