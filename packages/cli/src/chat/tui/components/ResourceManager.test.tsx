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

  it("arms delete with d and confirms only with enter", async () => {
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
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("enter to delete"));
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("schedules", tabs[1]!.items[0], "delete"),
    );
  });

  // A held `d` auto-repeats, so a repeated `d` must never be the confirming step.
  it("never deletes on a repeated d", async () => {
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
    view.stdin.write("\x1b[C");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("[schedules]"));
    for (const _ of [1, 2, 3, 4]) view.stdin.write("d");
    view.stdin.write("dd");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onAction).not.toHaveBeenCalled();
  });

  it("shows the tab's delete wording and leaves rows that opt out alone", async () => {
    const onAction = vi.fn();
    const sessionTabs: readonly ResourceManagerTab[] = [
      {
        id: "sessions",
        label: "sessions",
        canDelete: true,
        deleteLabel: "clear this session's transcript",
        items: [
          { id: "s-old", label: "older session", canDelete: false },
          { id: "s-now", label: "open session", status: "current" },
        ],
      },
    ];
    const view = render(
      <ResourceManager
        theme={defaultTuiTheme}
        tabs={sessionTabs}
        columns={100}
        rows={24}
        onAction={onAction}
        onClose={() => {}}
      />,
    );
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("older session"));
    expect(view.lastFrame() ?? "").not.toContain("d delete");
    view.stdin.write("d");
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("sessions", sessionTabs[0]!.items[0], "open"),
    );
    expect(onAction).not.toHaveBeenCalledWith("sessions", expect.anything(), "delete");

    view.stdin.write("j");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("d delete"));
    view.stdin.write("d");
    await vi.waitFor(() =>
      expect(view.lastFrame() ?? "").toContain("enter to clear this session's transcript"),
    );
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(onAction).toHaveBeenCalledWith("sessions", sessionTabs[0]!.items[1], "delete"),
    );
  });
});
