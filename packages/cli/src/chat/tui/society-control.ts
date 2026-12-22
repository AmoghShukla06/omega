/**
 * The TUI's narrow society-control surface. The live controller attaches it as `controller.societyControl`, bound to
 * the same in-process control handle that emits canonical `agent.control` stream events.
 *
 * A verb returns `false` when no live society run can take it (none is running, or its route has no controls), so the
 * overlay never claims a pause, stop or hold that did not happen. `steer` resolves with the outcome's `status`
 * (`delivered`, `queued` for a remote member's next input, `not_running`, or `unavailable` when no run can take it).
 */
export interface TuiSocietyControl {
  readonly pause: (taskId: string) => boolean | void;
  readonly resume: (taskId: string) => boolean | void;
  readonly stop: (taskId: string) => boolean | void;
  readonly hold: () => boolean | void;
  readonly release: () => boolean | void;
  readonly steer: (taskId: string, note: string) => void | Promise<unknown>;
  /** Run a member's work again at the swarm hub; it resolves `not_running` for a local society run. */
  readonly retry?: (taskId: string) => Promise<unknown>;
  readonly approve?: (taskId: string) => void;
  readonly reject?: (taskId: string) => void;
}

/** Narrow the controller's optional `societyControl` extension without coupling the shared TUI contract to core. */
export function tuiSocietyControlOf(controller: unknown): TuiSocietyControl | undefined {
  if (typeof controller !== "object" || controller === null) return undefined;
  const candidate = (controller as { readonly societyControl?: unknown }).societyControl;
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const surface = candidate as Partial<TuiSocietyControl>;
  return typeof surface.pause === "function" &&
    typeof surface.resume === "function" &&
    typeof surface.stop === "function" &&
    typeof surface.hold === "function" &&
    typeof surface.release === "function" &&
    typeof surface.steer === "function"
    ? (candidate as TuiSocietyControl)
    : undefined;
}
