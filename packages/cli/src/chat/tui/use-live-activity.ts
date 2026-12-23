import { useEffect, useRef, useState } from "react";
import type { RunningProcess } from "../process-registry.js";
import type { TuiStatus, TuiThinking, TuiTool } from "./types.js";
import type { LiveActivitySource } from "./components/WorkingIndicator.js";
import { createLiveActivityTracker, type LiveActivityTracker } from "./live-activity-tracker.js";
import {
  formatTurnSettle,
  isStatusNotice,
  stallThresholdsFromEnv,
  type TurnSettle,
} from "./live-activity.js";
import {
  advanceTray,
  createBackgroundActivity,
  EMPTY_TRAY,
  expireTray,
  trayEntriesFromProcesses,
  type BackgroundActivity,
  type TrayEntry,
  type TrayState,
} from "./background-tray.js";

/** While background rows run, the process list is re-read at most this often (it shells out to `ps`). */
export const TRAY_PROCESS_REFRESH_MS = 10_000;

/** The App's live slice the activity line reads. */
export interface LiveActivityView {
  readonly statusLabel: string;
  readonly tools: readonly TuiTool[];
  readonly streaming: string;
  readonly thinking?: TuiThinking | undefined;
}

/** The settled summary the status bar shows until the next busy period starts. */
export interface LiveActivitySettle {
  readonly text: string;
  readonly outcome: TurnSettle["outcome"];
}

export interface LiveActivityHandle {
  /** Record a status frame (call first in `onStatus`, label-only frames included). */
  status(patch: Partial<Pick<TuiStatus, "busy" | "statusLabel">>): void;
  delta(text: string): void;
  thinking(thinking: TuiThinking): void;
  tool(tool: Pick<TuiTool, "id" | "state">): void;
  message(role: string, text: string): void;
  touch(): void;
  /** Wrap a promise the TUI waits on so the tray shows it while it runs. Returns the same promise. */
  track<T>(label: string, work: Promise<T>): Promise<T>;
  /** The source the activity line reads on every tick. */
  source(view: LiveActivityView): LiveActivitySource;
  /** The tray's clock tick: expire finished rows; re-read the process list now and then. */
  tick(now: number): void;
}

export interface LiveActivityState {
  readonly handle: LiveActivityHandle;
  readonly settle: LiveActivitySettle | undefined;
  readonly tray: TrayState;
}

/**
 * The App's live-activity wiring in one place: the tracker the controller handlers feed, the settled
 * summary for the status bar, and the background tray. Kept out of App.tsx so the App changes only
 * where events arrive and where things paint.
 *
 * The process list (`controller.listProcesses`) shells out to `ps`, so it is never polled on a fast
 * clock: it is re-read when the busy state or the background-lane count changes (the controller
 * reports both on its status frames), and every {@link TRAY_PROCESS_REFRESH_MS} while a background row
 * runs — the tray's own once-a-second clock drives that, so no extra timer exists, and an idle session
 * with nothing in the background reads nothing.
 */
export function useLiveActivity(input: {
  /** May resolve later: the live controller reads `ps` off the Ink event loop. */
  readonly listProcesses?: (() => readonly RunningProcess[] | Promise<readonly RunningProcess[]>) | undefined;
  readonly busy: boolean;
  readonly bgTasks: number;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): LiveActivityState {
  const [settle, setSettle] = useState<LiveActivitySettle | undefined>(undefined);
  const [tray, setTray] = useState<TrayState>(EMPTY_TRAY);
  const listRef = useRef(input.listProcesses);
  listRef.current = input.listProcesses;
  const stateRef = useRef<
    | {
        readonly tracker: LiveActivityTracker;
        readonly activity: BackgroundActivity;
        processEntries: readonly TrayEntry[];
        lastProcessRead: number;
        handle?: LiveActivityHandle;
      }
    | undefined
  >(undefined);
  if (stateRef.current === undefined) {
    stateRef.current = {
      tracker: createLiveActivityTracker(),
      activity: createBackgroundActivity(),
      processEntries: [],
      lastProcessRead: 0,
    };
  }
  const live = stateRef.current;
  const thresholds = stallThresholdsFromEnv(input.env);

  const fold = (now: number, readProcesses: boolean): void => {
    if (readProcesses && listRef.current !== undefined) {
      const listed = listRef.current();
      live.lastProcessRead = now;
      if (Array.isArray(listed)) {
        live.processEntries = trayEntriesFromProcesses(listed, now);
      } else {
        void Promise.resolve(listed).then((rows) => {
          const at = Date.now();
          live.processEntries = trayEntriesFromProcesses(rows, at);
          setTray((prev) => advanceTray(prev, [...live.processEntries, ...live.activity.entries()], at));
        }, () => undefined);
      }
    }
    const observed = [...live.processEntries, ...live.activity.entries()];
    setTray((prev) => advanceTray(prev, observed, now));
  };

  if (live.handle === undefined) {
    live.handle = {
      status(patch) {
        const ended = live.tracker.status(patch, Date.now());
        // The status line shows it only while idle, and a period with nothing to report (start-up, a
        // compaction, a blink-fast command) keeps the last turn's summary instead of blanking it.
        if (ended !== undefined)
          setSettle({ text: formatTurnSettle(ended), outcome: ended.outcome });
      },
      delta: (text) => live.tracker.delta(text, Date.now()),
      thinking: (thinking) => live.tracker.thinking(thinking.text, Date.now()),
      tool: (tool) => live.tracker.tool(tool, Date.now()),
      message: (role, text) => live.tracker.message(role, text, Date.now()),
      touch: () => live.tracker.touch(Date.now()),
      track: (label, work) => live.activity.track(label, work),
      source: (view) => {
        const snap = live.tracker.snapshot();
        const running = view.tools
          .filter((tool) => tool.state === "running")
          .map((tool) => tool.id);
        const oldest = live.tracker.oldestToolSince(running);
        return {
          busySince: snap.busySince,
          lastDataAt: snap.lastDataAt,
          // A one-off notice in the label is not the phase: keep the label that named the work.
          statusLabel: isStatusNotice(view.statusLabel) ? snap.phaseLabel : view.statusLabel,
          labelSince: snap.labelSince,
          tools: view.tools,
          ...(oldest !== undefined ? { oldestToolSince: oldest } : {}),
          ...(view.thinking !== undefined
            ? { thinkingText: view.thinking.text, thinkingStreaming: view.thinking.streaming }
            : {}),
          answerStreaming: view.streaming.length > 0,
          outputChars: snap.outputChars,
          ...(snap.failover !== undefined ? { failover: snap.failover } : {}),
          ...(snap.reasoningLabel !== undefined ? { reasoningLabel: snap.reasoningLabel } : {}),
          ...(snap.statusNotice !== undefined ? { statusNotice: snap.statusNotice } : {}),
          quietAfterMs: thresholds.quietAfterMs,
          stallAfterMs: thresholds.stallAfterMs,
        };
      },
      tick(now) {
        const runningProcessRow = live.processEntries.some((entry) => entry.status === "running");
        if (runningProcessRow && now - live.lastProcessRead >= TRAY_PROCESS_REFRESH_MS) {
          fold(now, true);
          return;
        }
        setTray((prev) => expireTray(prev, now));
      },
    };
  }

  // Background lanes start and stop on status frames, and MCP servers finish connecting around the
  // start-up frame: re-read the list on those edges only (two `ps` reads a turn, none while idle).
  useEffect(() => {
    fold(Date.now(), true);
  }, [input.busy, input.bgTasks]);
  // Work the TUI waits on reports itself; no process read needed.
  useEffect(() => live.activity.subscribe(() => fold(Date.now(), false)), []);

  return { handle: live.handle, settle, tray };
}
