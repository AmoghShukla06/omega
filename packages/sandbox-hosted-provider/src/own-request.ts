/**
 * Own-property reads of a hosted sandbox's command request, its options and the host environment (PPOLL-SANDBOX-b, lead
 * ruling 209).
 *
 * `command.stdin` asks `Object.prototype` whenever the request has no `stdin` of its own, so a prototype-pollution bug
 * anywhere in the process (a JSON merge that writes `__proto__.stdin`, or code that defines a property there) would feed
 * every hosted command that names no stdin, an inherited `env` or `args` would reach the program, an inherited `apiUrl`
 * or `domain` would send the service's API key or access token to another host, and `process.env.NAME` answers an unset
 * name from `Object.prototype`. These helpers read a request, an option or a host variable as its owner holds it:
 *
 * - {@link ownRunCommand} and {@link ownExecInput} copy a `SandboxRunCommand` or a `SandboxExecInput` into an object with
 *   no prototype, each field as the request holds it itself or through its own class or base object (`ownField`), and
 *   its `env` as its own entries only;
 * - {@link ownOptionCopy} does the same for any declared list of option fields;
 * - {@link childEnvironment} starts a command's environment with no prototype, so a variable name such as `__proto__` or
 *   `constructor` is an ordinary entry and nothing `Object.prototype` holds is part of it;
 * - {@link hostVariable} reads a host variable only when `process.env` holds it.
 *
 * On a clean `Object.prototype` each answers exactly what the plain read answered. This package's copy of the pattern
 * in `@omega/core`'s sandbox-request.ts (a package may not import another package's sources). Internal: the package
 * index does not export it. pollution-red/ppoll-sandbox-hosted.test.ts checks each field list against its declaration.
 */
import type { SandboxExecInput, SandboxRunCommand } from "@omega/core";

/**
 * `true` when `List` names every key of `T`, else `never`: `const complete: EveryField<T, typeof LIST> = true` stops
 * compiling when a field is added to `T` and not to the list, so a new field is never silently dropped by a copy.
 */
export type EveryField<T, List extends readonly PropertyKey[]> = [Exclude<keyof T, List[number]>] extends [never] ? true : never;

/** Every field of `SandboxRunCommand`, as `@omega/core` declares it. */
export const HOSTED_RUN_COMMAND_FIELDS = [
  "command", "args", "cwd", "env", "maxOutputBytes", "onStderrChunk", "onStdoutChunk", "outputEncoding", "signal", "stdin", "timeoutMs"
] as const satisfies readonly (keyof SandboxRunCommand)[];
const runCommandFieldsComplete: EveryField<SandboxRunCommand, typeof HOSTED_RUN_COMMAND_FIELDS> = true;
void runCommandFieldsComplete;

/** Every field of `SandboxExecInput`, as `@omega/core` declares it. */
export const HOSTED_EXEC_INPUT_FIELDS = [
  "command", "args", "cwd", "timeoutMs", "env", "envPassthrough", "stdin", "maxOutputBytes", "signal"
] as const satisfies readonly (keyof SandboxExecInput)[];
const execInputFieldsComplete: EveryField<SandboxExecInput, typeof HOSTED_EXEC_INPUT_FIELDS> = true;
void execInputFieldsComplete;

/**
 * A copy of `value` with no prototype that holds each of `keys` as `value` holds it itself or through its own class or
 * base object (`ownField`), and leaves out a key whose value is `undefined`. A key only `Object.prototype` holds is absent
 * from the copy, so every later read of it is `undefined`. Arrays, functions and nested objects are kept as they are.
 */
export function ownOptionCopy<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  const copy = Object.create(null) as Record<PropertyKey, unknown>;
  for (const key of keys) {
    const field = ownField(value, key);
    if (field !== undefined) copy[key as PropertyKey] = field;
  }
  return copy as Pick<T, K>;
}

/** An env map's own enumerable entries in an object with no prototype (what `{ ...env }` and `Object.entries(env)` read). */
export function ownEnvironmentMap<T extends Readonly<Record<string, string>> | undefined>(env: T): T {
  return env === undefined || env === null ? env : (ownCopy(env as Readonly<Record<string, string>>) as T);
}

/** A command environment to fill: no prototype, so it holds exactly the variables put into it. */
export function childEnvironment(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

/** The host variable `name` when `process.env` holds it (an unset name is `undefined`, never `Object.prototype`'s). */
export function hostVariable(name: string): string | undefined {
  return Object.hasOwn(process.env, name) ? process.env[name] : undefined;
}

/** `ownField(value, key)`, or `undefined` when there is no `value` (an optional nested option such as `resources`). */
export function ownFieldOf<T extends object, K extends keyof T>(value: T | undefined, key: K): T[K] | undefined {
  return value === undefined || value === null ? undefined : ownField(value, key);
}

/** The command request as the caller set it, in an object with no prototype, with `env` as its own entries only. */
export function ownRunCommand(command: SandboxRunCommand): SandboxRunCommand {
  const copy = ownOptionCopy(command, HOSTED_RUN_COMMAND_FIELDS) as { -readonly [K in keyof SandboxRunCommand]: SandboxRunCommand[K] };
  if (copy.env !== undefined) copy.env = ownEnvironmentMap(copy.env);
  return copy as SandboxRunCommand;
}

/** The exec input as the caller set it, in an object with no prototype, with `env` as its own entries only. */
export function ownExecInput(input: SandboxExecInput): SandboxExecInput {
  const copy = ownOptionCopy(input, HOSTED_EXEC_INPUT_FIELDS) as { -readonly [K in keyof SandboxExecInput]: SandboxExecInput[K] };
  if (copy.env !== undefined) copy.env = ownEnvironmentMap(copy.env);
  return copy as SandboxExecInput;
}

// This package's own-property helpers (own-fields.ts, the per-package copy the B2 close-out added).
import { ownCopy, ownField } from "./own-fields.js";
