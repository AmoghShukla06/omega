// Studio in-product orientation copy, glossary, shortcuts and canonical quickstart guide URL.

/** Live Omega Studio quickstart and reference guide. */
export const STUDIO_GUIDE_URL = "https://docs.futureagi.com/docs/omega/components/studio";

export const HOME_ORIENTATION_KEY = (project: string): string => `omega-studio-orientation-dismissed:${project}`;

export const HOME_SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ["↑ and ↓", "Move between agent cards"],
  ["1, 2, 3", "Send the focused card's 1st, 2nd or 3rd example"],
  ["g then r", "Jump to Recent chats"],
  ["?", "Open Help & keyboard shortcuts"]
];

export const STUDIO_GLOSSARY: ReadonlyArray<readonly [string, string]> = [
  ["Chat & Graph", "Chat talks to an agent like a user; Graph shows each step, tool call, approval and branch visually."],
  ["Turn & Branch", "Each send is a turn. Editing a step or rerunning from an earlier step creates a new branch without overwriting the original."],
  ["Pause points (⏸)", "Click the top ring on a graph card to pause before a step, or the bottom ring to pause after it. Saved pause points apply to reruns and forks too."],
  ["Timing & History", "Open Timing on the map pane for latency, tokens and cost per call; open History to inspect checkpoints and edit state."],
  ["Offline echo model", "New omega init scaffolds default to the offline echo model (repeats your message). Use Switch to a real model or omega login <vendor> to connect an LLM."]
];
