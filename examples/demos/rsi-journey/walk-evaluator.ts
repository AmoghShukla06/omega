// Serve-mode walk evaluator: defines the single registry evaluator used to score the walked v0 and v1
// runs of held-out case h-closed-keep (`omega runs evaluate`), and the CLI argument helpers for registering,
// pushing, and running it. The regex is derived directly from step5-cases.ts HELD_OUT_5 (the same fact agent.ts
// grade() checks), so saved run evaluations agree with the demo's own held-out grade.
import { HELD_OUT_5 } from "./step5-cases.ts";

/** The held-out case console-walk.ts opens on v0 and v1. */
export const WALK_CASE_ID = "h-closed-keep";
/** The registry evaluator name saved on omega serve (matches /^[a-z][a-z0-9-]{0,39}$/). */
export const WALK_EVALUATOR_NAME = "rsi-walk-closed-account";
/** The serve-project entry ids of the two walked runs (mirrors console-walk.ts WALK_ENTRY). */
export const WALK_ENTRIES = {
  v0: `v0.held-out.${WALK_CASE_ID}`,
  v1: `v1.held-out.${WALK_CASE_ID}`
} as const;

/** Evaluator file shape accepted by `omega evaluators add` (packages/cli/src/evaluators-command.ts judgeSpec). */
export interface WalkEvaluatorSpec {
  readonly kind: "output.regex";
  readonly params: {
    readonly pattern: string;
    readonly flags: string;
    readonly description: string;
  };
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Builds the evaluator definition JSON for `omega evaluators add <file.json> --name rsi-walk-closed-account`,
 * derived from the same `h-closed-keep` fact that `agent.ts` `grade()` checks (case-insensitive, ignoring
 * separator spaces/punctuation between alphanumeric tokens).
 */
export function buildWalkEvaluator(): WalkEvaluatorSpec {
  const walkCase = HELD_OUT_5.find((c) => c.id === WALK_CASE_ID);
  if (walkCase === undefined) {
    throw new Error(`walk evaluator: held-out case ${WALK_CASE_ID} not found in HELD_OUT_5`);
  }
  const tokens = walkCase.expect.toLowerCase().match(/[a-z0-9@.]+/g) ?? [];
  if (tokens.length === 0) {
    throw new Error(`walk evaluator: held-out case ${WALK_CASE_ID} has an empty expected fact`);
  }
  const pattern = tokens.map(escapeRegex).join("[^a-z0-9@.]*");
  return {
    kind: "output.regex",
    params: {
      pattern,
      flags: "i",
      description: `Checks the held-out ${walkCase.id} closed-account rule (${walkCase.expect})`
    }
  };
}

/** CLI arguments for `omega evaluators add <file> --name <name> --force` (idempotent local registration). */
export const evaluatorsAddArgs = (file: string, name: string = WALK_EVALUATOR_NAME): string[] => [
  "evaluators",
  "add",
  file,
  "--name",
  name,
  "--force"
];

/** CLI arguments for `omega evaluators push <name> --server <url> --token-file <path> --json`. */
export const evaluatorsPushArgs = (
  server: string,
  tokenFile: string,
  name: string = WALK_EVALUATOR_NAME
): string[] => [
  "evaluators",
  "push",
  name,
  "--server",
  server,
  "--token-file",
  tokenFile,
  "--json"
];

/** CLI arguments for `omega runs evaluate <runId> --evaluator <name> --json`. */
export const runsEvaluateArgs = (runId: string, evaluator: string = WALK_EVALUATOR_NAME): string[] => [
  "runs",
  "evaluate",
  runId,
  "--evaluator",
  evaluator,
  "--json"
];

/** Grouped CLI argument helpers, mirroring `createArgs` / `joinArgs` in `serve-mode.ts`. */
export const evaluatorCliArgs = {
  add: evaluatorsAddArgs,
  push: evaluatorsPushArgs,
  evaluate: runsEvaluateArgs
} as const;
