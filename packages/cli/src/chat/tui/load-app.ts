/**
 * Loads the full chat app behind the first screen, a part at a time.
 *
 * Loading a module holds the event loop until it and everything it imports is read and compiled, so one import of entry.ts
 * kept the first screen from showing a typed letter for as long as the whole app took. Each part here is a module the app
 * or its session loads anyway, in an order that leaves a similar amount for each; between two parts, typed keys are read and shown.
 * startup-fast-path.test.ts fails when the app no longer needs one of these files. The order comes from measured times.
 */
export const CHAT_APP_PARTS: readonly (readonly [file: string, load: () => Promise<unknown>])[] = [
  ["chat/tui/app-parts/memory.ts", () => import("./app-parts/memory.js")],
  ["chat/tui/app-parts/core-deliverables.ts", () => import("./app-parts/core-deliverables.js")],
  ["chat/tui/app-parts/core-workflow.ts", () => import("./app-parts/core-workflow.js")],
  ["chat/tui/app-parts/core-managed-agents.ts", () => import("./app-parts/core-managed-agents.js")],
  ["chat/tui/app-parts/core-sdk.ts", () => import("./app-parts/core-sdk.js")],
  ["chat/tui/app-parts/core.ts", () => import("./app-parts/core.js")],
  ["chat/turn-output.ts", () => import("../turn-output.js")],
  ["chat/tui/tui-surface-binding.ts", () => import("./tui-surface-binding.js")],
  ["chat/slash-command-runtime.ts", () => import("../slash-command-runtime.js")],
  ["chat/cd-surface.ts", () => import("../cd-surface.js")],
  ["chat-command.ts", () => import("../../chat-command.js")],
  ["chat/tui/App.tsx", () => import("./App.js")],
];

/** One turn of the event loop in which waiting input is read and drawn. */
export const inputTurn = (): Promise<void> =>
  new Promise((resolve) => setTimeout(() => setImmediate(resolve), 0));

/** Loads the parts one after another, with a turn for input after each. A part that fails stops it. */
export async function loadInParts(
  parts: readonly (readonly [file: string, load: () => Promise<unknown>])[],
): Promise<void> {
  for (const [, load] of parts) {
    await load();
    await inputTurn();
  }
}

export async function loadChatApp(): Promise<typeof import("./entry.js")> {
  await loadInParts(CHAT_APP_PARTS);
  return import("./entry.js");
}
