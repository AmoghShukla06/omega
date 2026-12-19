import { hasFlag, valueAfter } from "./utils.js";

/** The `--learning` values chat accepts; anything else is refused at launch. */
export const LEARNING_FLAG_ON_VALUES: readonly string[] = ["on", "true", "1", "yes"];
export const LEARNING_FLAG_OFF_VALUES: readonly string[] = ["off", "false", "0", "no"];

export function resolveLearningEnabled(args: readonly string[]): boolean {
  if (hasFlag(args, "--no-learning")) {
    return false;
  }
  const value = valueAfter(args, "--learning");
  return value === undefined || !LEARNING_FLAG_OFF_VALUES.includes(value.toLowerCase());
}

/** The launch refusal for a `--learning` value that is neither on nor off. */
export function learningFlagProblem(args: readonly string[]): string | undefined {
  const value = valueAfter(args, "--learning");
  if (value === undefined) return undefined;
  const lower = value.toLowerCase();
  if (LEARNING_FLAG_ON_VALUES.includes(lower) || LEARNING_FLAG_OFF_VALUES.includes(lower))
    return undefined;
  return `omega chat did not start: --learning takes on or off, not "${value}".\n`;
}
