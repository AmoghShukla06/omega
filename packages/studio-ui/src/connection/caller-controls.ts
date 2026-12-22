// Which control offers which action, and the abilities on THIS caller's list (info.caller.may) that decide it: one table.
// A control whose action the list refuses is off where it shows (disabled, or aria-disabled for a menu item) with the one
// reason from caller-may.ts ("Your role can't …", or "Only the server operator can …"), so it is never offered and then answered with a 403. When a row names
// two abilities, the action needs both and the first one refused gives the reason. Controls are named by their data-testid;
// caller-controls.test.tsx walks every one of them for a viewer and for an editor.

import type { StudioCallerAbility } from "@omega/studio-protocol/client";

export interface CallerControl {
  /** The action, in the words the caller popover's "You can't" panel uses for it. */
  readonly action: string;
  readonly abilities: readonly StudioCallerAbility[];
  /** The data-testid of every control that offers the action. */
  readonly controls: readonly string[];
}

export const CALLER_CONTROLS: readonly CallerControl[] = [
  // Send and Run where there is no conversation yet (a new chat, a Graph run that keeps a conversation) start one: there they
  // need "threads:create" first, then "run" (the composers' startsConversation); on a conversation that exists, "run" alone.
  { action: "Send a chat message, edit it or retry a reply", abilities: ["run"], controls: ["chat-send", "chat-edit", "chat-retry"] },
  { action: "Run an agent (Run, Send, Run this turn again, Retry this step)", abilities: ["run"], controls: ["run-submit", "turn-action-run-again", "retry-step"] },
  { action: "Start a chat from an agent's card", abilities: ["threads:create", "run"], controls: ["ask-send", "example-chip"] },
  { action: "Start a new chat", abilities: ["threads:create"], controls: ["thread-new", "turn-action-new-conversation"] },
  { action: "Delete chats", abilities: ["threads:delete"], controls: ["thread-delete", "rail-prune", "confirm-delete"] },
  { action: "Delete runs", abilities: ["runs:delete"], controls: ["run-delete"] },
  { action: "Rename a chat or edit its metadata", abilities: ["threads:update"], controls: ["thread-rename", "thread-metadata-edit"] },
  { action: "Create an assistant", abilities: ["assistants:create"], controls: ["preset-new"] },
  { action: "Make a schedule", abilities: ["crons:create"], controls: ["schedule-new"] },
  // A schedule's own controls (SchedulesPanel): Pause or Resume, Edit and its Save changes are its update; Run now is decided as the same
  // update, then as the run it would start (runNowAbilities: runs:create or run, and threads:create for a new conversation each time).
  // Save changes (schedule-save) and Delete schedule (schedule-delete-confirm) show only once Edit or Delete opened them, so a caller
  // the list refuses never reaches them; they are off the same way (schedules-refused.test.tsx) and are not walked here.
  { action: "Pause, resume or edit a schedule", abilities: ["crons:update"], controls: ["schedule-pause", "schedule-edit"] },
  { action: "Run a schedule now", abilities: ["crons:update"], controls: ["schedule-run-now"] },
  { action: "Delete a schedule", abilities: ["crons:delete"], controls: ["schedule-delete"] },
  // Run several inputs starts runs without a conversation (POST /studio/v1/runs/batch); its sheet's Run button is off the same way.
  { action: "Run several inputs", abilities: ["runs:create"], controls: ["run-many-open"] },
  { action: "Open an agent's code", abilities: ["source:read"], controls: ["node-code", "step-view-node-code"] },
  // The header's Deploy, on a phone the ☰ menu's Deployment item that stands in for it, and inside an agent the Deploy menu's item.
  { action: "Deploy", abilities: ["deployment:deploy"], controls: ["header-deploy", "header-menu-deploy", "header-deploy-menu-deploy"] },
  // Its own gate: with Deploy refused, the header's Stop or resume opens Stop and Resume alone (with Deploy, they sit in the Deploy panel);
  // on a phone the ☰ menu's item opens them, and inside an agent the Deploy menu's.
  { action: "Stop or resume the deployment", abilities: ["deployment:stop"], controls: ["header-stop", "header-menu-stop", "header-deploy-menu-stop"] },
  { action: "Create a tracing project", abilities: ["projects:create"], controls: ["project-new"] },
  { action: "Rename a tracing project", abilities: ["projects:update"], controls: ["project-rename"] },
  { action: "Delete a tracing project", abilities: ["projects:delete"], controls: ["project-delete"] },
  // A new queue made in the Add to queue chooser is off there the same way (its "New queue…" choice and name field).
  { action: "Create a review queue", abilities: ["queues:create"], controls: ["queues-new"] },
  { action: "Delete a review queue", abilities: ["queues:delete"], controls: ["queue-delete"] },
  // The Runs row menu's item and the chooser's Add (the checkboxes, a run's ⋯ menu, a turn's menu all open the chooser).
  // Every menu's "Add to review queue…" (the Runs row, a turn's menu, the run menu) is the same add.
  { action: "Add runs to a review queue", abilities: ["queues:add"], controls: ["run-add-to-queue", "aq-add", "turn-action-add-to-queue", "run-menu-add-to-queue"] },
  { action: "Review runs in a queue", abilities: ["queues:review"], controls: ["reviewer-claim"] },
  // The Evaluators sheet: a new version is the same create on the server, so New version is off with New evaluator.
  { action: "Create an evaluator or a new version of one", abilities: ["evaluators:create"], controls: ["evaluator-new", "evaluator-next"] },
  { action: "Delete an evaluator", abilities: ["evaluators:delete"], controls: ["evaluator-delete"] },
  // The Tests sheet and a step's Keep as a test: every write to a test set's tests is one update decision on the server.
  { action: "Add, import, edit or remove tests", abilities: ["datasets:update"], controls: ["dataset-row-edit", "dataset-row-remove", "dataset-example-save", "dataset-import-open", "dataset-add-open"] },
  { action: "Delete a test set", abilities: ["datasets:delete"], controls: ["dataset-delete"] },
  { action: "Run tests", abilities: ["experiments:create"], controls: ["experiment-start"] },
  // An assistant's own update (the assistants sheet's Edit, Make default and Use vN), and a node's settings or gear saved as the
  // chosen assistant's next version. With the graph as written chosen, that Save makes a new assistant: there it is off on
  // "assistants:create" instead (NodeSettings.tsx, NodeGear.tsx).
  { action: "Edit an assistant, make it the default or switch its version", abilities: ["assistants:edit"], controls: ["preset-edit", "preset-default", "preset-activate", "settings-save", "gear-save"] },
  { action: "Delete an assistant", abilities: ["assistants:delete"], controls: ["preset-delete"] },
  // Duplicate opens the new-assistant form from a version: a create, like New agent.
  { action: "Duplicate an assistant's version as a new assistant", abilities: ["assistants:create"], controls: ["preset-duplicate"] },
  // Keep for this conversation and Stop keeping write the conversation's model (its PATCH, the same decision as a rename).
  { action: "Keep a model for a chat", abilities: ["threads:update"], controls: ["keep-model", "stop-keeping-model"] },
  // A node's Edit output and fork and Replay from here (its panel, and a step's ⋯ menu), and a step's Replay from here and Edit <node>
  // (ForkActions.tsx): a fork or a replay starts a run, POST .../fork (its Preview the same request with ?dryRun=1), decided as runs:create;
  // the fork panel says a refusal of it in the run ability's words, so the list must allow both.
  { action: "Fork a run from a step or replay it", abilities: ["run", "runs:create"], controls: ["node-fork-edit", "node-fork-replay", "step-fork-replay", "step-fork-edit"] },
  // The rail's Open a deployment thread: the server's import makes a conversation and carries its runs (ImportThreadAction.tsx).
  { action: "Open a deployment chat here", abilities: ["threads:create", "runs:create"], controls: ["thread-import-open"] },
  // A turn's Share… and the share sheet's Create link: making, replacing and revoking a link are one decision on the server.
  { action: "Share a run", abilities: ["shares:create"], controls: ["turn-action-share", "share-create"] },
  { action: "Rate a run", abilities: ["feedback:create"], controls: ["run-feedback-up", "run-feedback-down"] },
  // The keyed store sheet's Add and Save (and an item's Delete, the same write).
  { action: "Add, change or delete keyed store items", abilities: ["store:write"], controls: ["keyed-store-add", "keyed-store-save", "keyed-store-delete"] },
  { action: "Add or change memories", abilities: ["memory:write"], controls: ["memory-add"] },
  // Only the server operator may try a call, like opening an agent's code.
  { action: "Try a call", abilities: ["calls:try"], controls: ["step-view-try-call"] }
];
