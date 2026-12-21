import { describe, expect, it } from "vitest";
import type { RunningProcess } from "../process-registry.js";
import {
  ACTIVITY_SHOW_AFTER_MS,
  EMPTY_TRAY,
  TRAY_LINGER_MS,
  advanceTray,
  createBackgroundActivity,
  expireTray,
  trayEntriesFromProcesses,
  trayView,
  type TrayEntry,
} from "./background-tray.js";

const T0 = 1_700_000_000_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const lane = (
  status: RunningProcess["status"],
  over: Partial<RunningProcess> = {},
): RunningProcess => ({
  id: "bg-1",
  kind: "background-task",
  label: "research the auth flow",
  status,
  startedAt: iso(T0),
  detail: "researcher",
  ...over,
});

describe("trayEntriesFromProcesses", () => {
  it("keeps lanes, running controller shells and connecting MCP servers; drops steady-state rows", () => {
    const rows: RunningProcess[] = [
      lane("running"),
      {
        id: "sh-1",
        kind: "shell",
        label: "npm run build",
        status: "running",
        startedAt: iso(T0 + 1_000),
      },
      { id: "sh-2", kind: "shell", label: "old", status: "done" },
      { id: "mcp-a", kind: "mcp", label: "github", status: "running", detail: "starting" },
      { id: "mcp-b", kind: "mcp", label: "linear", status: "running", detail: "ready · 12 tools" },
      {
        id: "mcp-c",
        kind: "mcp",
        label: "notion",
        status: "failed",
        detail: "dead · breaker open",
      },
      { id: "soc", kind: "society", label: "society", status: "running" },
      { id: "sch", kind: "scheduled", label: "nightly report", status: "running" },
    ];
    const entries = trayEntriesFromProcesses(rows, T0 + 5_000);
    expect(entries.map((e) => [e.id, e.status, e.label])).toEqual([
      ["task:bg-1", "running", "research the auth flow"],
      ["shell:sh-1", "running", "npm run build"],
      ["mcp:mcp-a", "running", "connecting github"],
    ]);
    expect(entries[0]!.since).toBe(T0);
    // No start time: timed from when it was first seen.
    expect(
      trayEntriesFromProcesses(
        [{ id: "x", kind: "shell", label: "sleep 9", status: "running" }],
        T0 + 7,
      )[0]!.since,
    ).toBe(T0 + 7);
  });
});

describe("advanceTray", () => {
  it("shows a finish as ✓ for a while, then lets it go", () => {
    const running = advanceTray(
      EMPTY_TRAY,
      trayEntriesFromProcesses([lane("running")], T0),
      T0 + 1_000,
    );
    expect(running.entries.map((e) => e.status)).toEqual(["running"]);
    const done = advanceTray(running, trayEntriesFromProcesses([lane("done")], T0), T0 + 65_000);
    expect(done.entries).toEqual([
      expect.objectContaining({ id: "task:bg-1", status: "done", since: T0, endedAt: T0 + 65_000 }),
    ]);
    expect(trayView(done, T0 + 66_000, 80).rows[0]).toMatchObject({
      glyph: "✓",
      time: "done after 1m 05s",
    });
    expect(
      advanceTray(done, trayEntriesFromProcesses([lane("done")], T0), T0 + 65_000 + TRAY_LINGER_MS)
        .entries,
    ).toEqual([]);
    expect(expireTray(done, T0 + 65_000 + TRAY_LINGER_MS - 1)).toBe(done);
    expect(expireTray(done, T0 + 65_000 + TRAY_LINGER_MS).entries).toEqual([]);
  });

  it("keeps a parked reply lane visible and labels it waiting", () => {
    const entries = trayEntriesFromProcesses([lane("waiting")], T0);
    expect(entries[0]).toMatchObject({ status: "waiting", label: "research the auth flow · waiting for reply" });
    const state = advanceTray(EMPTY_TRAY, entries, T0);
    expect(trayView(state, T0 + 5_000, 80).rows[0]).toMatchObject({ tone: "waiting", time: "waiting for reply" });
    expect(trayView(state, T0 + 5_000, 80).footer).toBe("1 active in background · /ps to see or stop (k)");
    expect(advanceTray(state, [], T0 + 5_000).entries[0]).toMatchObject({ status: "done" });
  });

  it("shows a failure as ✗ and a resumable stop as ↻", () => {
    const running = advanceTray(
      EMPTY_TRAY,
      trayEntriesFromProcesses([lane("running"), lane("running", { id: "bg-2" })], T0),
      T0,
    );
    const ended = advanceTray(
      running,
      trayEntriesFromProcesses([lane("failed"), lane("stale", { id: "bg-2" })], T0),
      T0 + 4_000,
    );
    const view = trayView(ended, T0 + 4_000, 80);
    expect(view.rows.map((r) => [r.glyph, r.tone])).toEqual([
      ["✗", "failed"],
      ["↻", "stale"],
    ]);
    expect(view.footer).toBeUndefined();
  });

  it("a row that vanishes while running finished; a finished row nobody saw running never appears", () => {
    const shell: TrayEntry = {
      id: "shell:1",
      kind: "shell",
      label: "sleep 3",
      since: T0,
      status: "running",
    };
    const gone = advanceTray({ entries: [shell] }, [], T0 + 3_000);
    expect(gone.entries).toEqual([{ ...shell, status: "done", endedAt: T0 + 3_000 }]);
    expect(
      advanceTray(EMPTY_TRAY, trayEntriesFromProcesses([lane("done")], T0), T0 + 1).entries,
    ).toEqual([]);
  });

  it("returns the same state when nothing changed, so the App does not re-render", () => {
    const once = advanceTray(EMPTY_TRAY, trayEntriesFromProcesses([lane("running")], T0), T0);
    expect(advanceTray(once, trayEntriesFromProcesses([lane("running")], T0), T0 + 1_000)).toBe(
      once,
    );
  });
});

describe("stalled lanes", () => {
  it("keeps a stalled lane live and tells the operator how long it has been quiet", () => {
    const observed = trayEntriesFromProcesses([{
      ...lane("running"),
      stalled: true,
      stalledForMs: 5 * 60 * 1_000 + 1_000,
    }], T0);
    expect(observed[0]).toMatchObject({ status: "stalled", stalledForMs: 301_000 });
    const view = trayView({ entries: observed }, T0, 80);
    expect(view.rows[0]).toMatchObject({ glyph: "!", tone: "stalled", time: "stalled 5m 01s" });
    expect(view.footer).toContain("1 stalled");
  });
});

describe("trayView", () => {
  it("lists what runs (oldest first) with its time, and says how to stop it", () => {
    const state = advanceTray(
      EMPTY_TRAY,
      [
        {
          id: "shell:1",
          kind: "shell",
          label: "npm run build",
          since: T0 + 52_000,
          status: "running",
        },
        {
          id: "task:1",
          kind: "task",
          label: "research the auth flow",
          since: T0,
          status: "running",
        },
      ],
      T0,
    );
    const view = trayView(state, T0 + 64_000, 80);
    expect(view.rows.map((r) => `${r.glyph} ${r.tag} ${r.text} · ${r.time}`)).toEqual([
      "◦ task  research the auth flow · 1m 04s",
      "◦ shell npm run build · 12s",
    ]);
    expect(view.footer).toBe("2 running in background · /ps to see or stop (k)");
    expect(view.hidden).toBe(0);
  });

  it("caps the rows and counts the rest", () => {
    const entries: TrayEntry[] = Array.from({ length: 5 }, (_, i) => ({
      id: `task:${i}`,
      kind: "task",
      label: `lane ${i}`,
      since: T0 + i,
      status: "running",
    }));
    const view = trayView({ entries }, T0 + 10_000, 80);
    expect(view.rows).toHaveLength(3);
    expect(view.hidden).toBe(2);
  });

  it("clips long labels to the width", () => {
    const view = trayView(
      {
        entries: [
          { id: "task:1", kind: "task", label: "x".repeat(200), since: T0, status: "running" },
        ],
      },
      T0,
      40,
    );
    const row = view.rows[0]!;
    expect([...`${row.glyph} ${row.tag} ${row.text} · ${row.time}`].length).toBeLessThanOrEqual(40);
    expect(row.text.endsWith("…")).toBe(true);
  });

  it("work the TUI waits on shows only once it has taken a moment, and has no /ps hint", () => {
    const entry: TrayEntry = {
      id: "activity:1",
      kind: "activity",
      label: "loading the session",
      since: T0,
      status: "running",
    };
    expect(trayView({ entries: [entry] }, T0 + ACTIVITY_SHOW_AFTER_MS - 1, 80).rows).toEqual([]);
    const view = trayView({ entries: [entry] }, T0 + ACTIVITY_SHOW_AFTER_MS, 80);
    expect(view.rows[0]).toMatchObject({ glyph: "◦", tag: "", text: "loading the session" });
    expect(view.footer).toBe("1 running in background");
  });
});

describe("createBackgroundActivity", () => {
  it("passes the promise through and records start and finish", async () => {
    let now = T0;
    const activity = createBackgroundActivity(() => now);
    const seen: number[] = [];
    const off = activity.subscribe(() => seen.push(activity.entries().length));
    let resolve!: (value: string) => void;
    const work = new Promise<string>((r) => {
      resolve = r;
    });
    expect(activity.track("loading the session", work)).toBe(work);
    expect(activity.entries()).toEqual([
      expect.objectContaining({ label: "loading the session", status: "running", since: T0 }),
    ]);
    now = T0 + 2_500;
    resolve("ok");
    await work;
    await Promise.resolve();
    expect(activity.entries()).toEqual([
      expect.objectContaining({ status: "done", endedAt: T0 + 2_500 }),
    ]);
    now = T0 + 2_500 + TRAY_LINGER_MS;
    expect(activity.entries()).toEqual([]);
    expect(seen).toEqual([1, 1]);
    off();
  });

  it("marks a rejection as failed without copying its message, and leaves the rejection to the caller", async () => {
    const activity = createBackgroundActivity(() => T0);
    const work = Promise.reject(new Error("secret-ish provider text"));
    const tracked = activity.track("connecting MCP github", work);
    await expect(tracked).rejects.toThrow("secret-ish provider text");
    await Promise.resolve();
    const entry = activity.entries()[0]!;
    expect(entry.status).toBe("failed");
    expect(entry.reason).toBeUndefined();
  });

  it("an instant operation leaves no ✓ behind", () => {
    const state = advanceTray(
      { entries: [] },
      [
        {
          id: "activity:1",
          kind: "activity",
          label: "x",
          since: T0,
          status: "done",
          endedAt: T0 + 200,
        },
      ],
      T0 + 200,
    );
    expect(state.entries).toEqual([]);
    const seen = advanceTray(
      {
        entries: [{ id: "activity:1", kind: "activity", label: "x", since: T0, status: "running" }],
      },
      [
        {
          id: "activity:1",
          kind: "activity",
          label: "x",
          since: T0,
          status: "done",
          endedAt: T0 + 200,
        },
      ],
      T0 + 200,
    );
    expect(seen.entries).toEqual([]);
  });
});
