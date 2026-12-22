// Shared React context for saved entry breakpoints.
// Lives in its own module so tests that mock `../breakpoints/Breakpoints.js` without providing
// `BreakpointsProvider` keep working cleanly while rerun/fork controls still read saved pause points.
import { createContext, useContext, type ReactElement, type ReactNode } from "react";
import type { StudioBreakpoints, StudioRunBreakpoints } from "@omega/studio-protocol/client";
import type { BreakpointRules, BreakpointSet, BreakpointSide } from "./breakpoint-rules.js";
import type { StepThroughActions } from "./StepThrough.js";

export interface BreakpointsValue {
  readonly set: BreakpointSet;
  readonly rules: BreakpointRules;
  readonly cleared?: boolean;
  /** Feedback belongs to the current entry/run and latest edit, never just the saved preference. */
  readonly application?: { readonly message: string; readonly accepted?: StudioRunBreakpoints; readonly unchanged?: true } | undefined;
  /** The selected run's own pause points, once read; differs: they are not the saved ones. */
  readonly run?: { readonly set: BreakpointSet; readonly differs: boolean } | undefined;
  /** The selected run's own pause points could not be read: the saved ones are shown. */
  readonly runReadFailed?: boolean;
  toggle(nodeId: string, side: BreakpointSide): void;
  /** Offered when at least one step can pause after it. */
  readonly stepThrough?: StepThroughActions | undefined;
  /** The breakpoints a new run of the entry starts with (only ones that can fire on its graph now). */
  sendable(): StudioBreakpoints | undefined;
  /** Why this caller may not set pause points (their role may not run this agent); absent or null when they may. */
  readonly refused?: string | null;
}

export const BreakpointsContext = createContext<BreakpointsValue | undefined>(undefined);

/** Provides the entry's saved pause points to descendant rerun/fork controls without drawing the map bar. */
export function BreakpointsProvider({ value, children }: { readonly value: BreakpointsValue; readonly children: ReactNode }): ReactElement {
  return <BreakpointsContext.Provider value={value}>{children}</BreakpointsContext.Provider>;
}

/** Reads the entry's pause points when mounted inside an EntryView; undefined in standalone views/tests. */
export function useOptionalBreakpoints(): BreakpointsValue | undefined {
  return useContext(BreakpointsContext);
}
