/**
 * Own-property reads of a sandbox's command request, its options and the host environment (PPOLL-SANDBOX).
 *
 * `command.stdin` asks `Object.prototype` whenever the request has no `stdin` of its own, so a prototype-pollution bug
 * anywhere in the process (a JSON merge that writes `__proto__.stdin`) would feed every command that names no stdin, an
 * inherited `env` or `args` would reach the program, an inherited `commandApprover` would approve it, and an inherited
 * `inheritEnv` would hand it the host's variables. Node's `child_process.spawn` also copies an environment object with
 * `for...in`, which visits every enumerable key `Object.prototype` holds, and `process.env.NAME` answers an unset name from
 * `Object.prototype`. These helpers read a request, an option or a host variable as its owner holds it:
 *
 * - {@link ownRunCommand} copies a {@link SandboxRunCommand} into an object with no prototype, each field as the request
 *   holds it itself or through its own class or base object (`ownField`), and its `env` as its own entries only;
 * - {@link ownOptionCopy} does the same for any declared list of fields;
 * - {@link ownEnvironmentMap} copies an env map's own enumerable entries into an object with no prototype, and
 *   {@link childEnvironment} starts a child's environment with no prototype, so `spawn` passes exactly the variables put
 *   into it;
 * - {@link hostVariable} reads a host variable only when `process.env` holds it.
 *
 * On a clean `Object.prototype` each answers exactly what the plain read answered. Internal: no package index exports
 * them. pollution-red/ppoll-sandbox.test.ts checks {@link SANDBOX_RUN_COMMAND_FIELDS} against the declaration.
 */
import { ownCopy, ownField } from "./own-fields.js"; import { types as utilTypes } from "node:util";
import type { SandboxRunCommand } from "./types.js";

/**
 * `true` when `List` names every key of `T`, else `never`: `const complete: EveryField<T, typeof LIST> = true` stops
 * compiling when a field is added to `T` and not to the list, so a new field is never silently dropped by a copy.
 */
export type EveryField<T, List extends readonly PropertyKey[]> = [Exclude<keyof T, List[number]>] extends [never] ? true : never;

/** Every optional field of {@link SandboxRunCommand}, as declared in types.ts. */
export const SANDBOX_RUN_COMMAND_FIELDS = [
  "args", "cwd", "env", "maxOutputBytes", "onStderrChunk", "onStdoutChunk", "outputEncoding", "signal", "stdin", "timeoutMs"
] as const satisfies readonly (keyof SandboxRunCommand)[];
const runCommandFieldsComplete: EveryField<Omit<SandboxRunCommand, "command">, typeof SANDBOX_RUN_COMMAND_FIELDS> = true;
void runCommandFieldsComplete;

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

/**
 * An env map's own enumerable entries in an object with no prototype (what `{ ...env }` and `Object.entries(env)` read),
 * so `for...in`, as `child_process.spawn` copies an environment, visits nothing else. `undefined` and `null` pass through.
 */
export function ownEnvironmentMap<T extends Readonly<Record<string, string>> | undefined>(env: T): T {
  return env === undefined || env === null ? env : (ownCopy(env as Readonly<Record<string, string>>) as T);
}

/** A child process environment to fill: no prototype, so `spawn` copies exactly the variables put into it. */
export function childEnvironment(): NodeJS.ProcessEnv {
  return Object.create(null) as NodeJS.ProcessEnv;
}

/** The host variable `name` when `process.env` holds it (an unset name is `undefined`, never `Object.prototype`'s). */
export function hostVariable(name: string): string | undefined {
  return Object.hasOwn(process.env, name) ? process.env[name] : undefined;
}

/** Which of a command's arguments are text to look for and open no file, by that very array of arguments. */
const searchText = new WeakMap<readonly string[], ReadonlySet<number>>();

/**
 * `args` of a search, with its pattern and its glob marked as text, so that the sandbox's command check does not read them
 * as files the search opens. The caller must keep what the search shows inside the sandbox's rules. The mark belongs to
 * this array: a command a model writes never has one, and a command built anew from the words loses it.
 */
export function withSearchText(args: string[]): string[] {
  const text = new Set<number>();
  // A value is never read as a flag, and after `--` come paths.
  for (let index = 0; index < args.length && args[index] !== "--"; index += 1) {
    if (["--regexp", "-e", "--glob"].includes(args[index]!)) text.add((index += 1));
    else if (args[index]!.startsWith("--include=")) text.add(index);
  }
  searchText.set(args, text);
  return args;
}

/** `argv` with a blank for every argument of `command` marked by {@link withSearchText}. */
export function withoutSearchText(command: SandboxRunCommand, argv: readonly string[] | undefined): readonly string[] | undefined {
  const args = ownField(command, "args"), text = args === undefined ? undefined : searchText.get(args);
  if (args === undefined || text === undefined) return argv;
  return (argv ?? [command.command, ...args]).map((word, index) => (text.has(index - 1) ? "" : word));
}

/**
 * The command request as the caller set it: `command` and each optional field the request holds itself or through its
 * own class or base object, in an object with no prototype, and `env` as its own entries only.
 */
export function ownRunCommand(command: SandboxRunCommand): SandboxRunCommand {
  const copy = ownOptionCopy(command, ["command", ...SANDBOX_RUN_COMMAND_FIELDS]) as { -readonly [K in keyof SandboxRunCommand]: SandboxRunCommand[K] };
  if (copy.env !== undefined) copy.env = ownEnvironmentMap(copy.env);
  // One argv for every reader: the guard reads it, then the executor spawns it, with awaits between.
  if (copy.args !== undefined) {
    const text = searchText.get(copy.args);
    copy.args = Object.freeze([...copy.args]) as string[];
    if (text !== undefined) searchText.set(copy.args, text);
  }
  return copy as SandboxRunCommand;
}

/** `ownField(value, key)`, or `undefined` when there is no `value` (an optional nested option such as `antiLeak`). */
export function ownFieldOf<T extends object, K extends keyof T>(value: T | undefined, key: K): T[K] | undefined {
  return value === undefined || value === null ? undefined : ownField(value, key);
}

// ---------------------------------------------------------------------------------------------------------------------
// PPOLL-SANDBOX-c: a command's environment request by rule R (lead rulings 192 and 249)
// ---------------------------------------------------------------------------------------------------------------------

const capturedHasOwn = Object.hasOwn;
const capturedIsProxy = utilTypes.isProxy;
const capturedPrototypeOf = Object.getPrototypeOf;
const capturedDescriptor = Object.getOwnPropertyDescriptor;
const capturedIsArray = Array.isArray;
const realmObjectPrototype = Object.prototype;

/**
 * The Proxy trap names a read through a Proxy relies on. A handler is an ordinary object, so a handler without its own
 * such trap (a plain `new Proxy(target, {})`) finds a function this realm's `Object.prototype` holds under that name and
 * uses it as the trap: what the Proxy then reports for its fields, its prototype or its keys is that function's answer.
 */
const READ_TRAPS = ["getOwnPropertyDescriptor", "getPrototypeOf", "ownKeys", "get"] as const;

function inheritedReadTrap(): string | undefined {
  for (const trap of READ_TRAPS) if (capturedHasOwn(realmObjectPrototype, trap)) return trap;
  return undefined;
}

/** Whether `holder` is an `Object.prototype`: this realm's, or another realm's (a `vm` context's), which ends its chain. */
function isObjectPrototype(holder: object): boolean {
  return holder === realmObjectPrototype
    || (capturedPrototypeOf(holder) === null && capturedHasOwn(holder, "isPrototypeOf") && capturedHasOwn(holder, "propertyIsEnumerable")
      && capturedHasOwn(holder, "__lookupGetter__"));
}

/**
 * Why `key` of `value` cannot be read as the caller's, as the clause after the refusal's "and", or `undefined` when it
 * can. An object with no Proxy on its chain always can: `ownField` reads it (a field only `Object.prototype` holds is
 * absent). Once a Proxy is `value` or one of its prototypes, a field counts only when a holder below an `Object.prototype`
 * has a property descriptor for it. Without one, the field is absent when the `get` trap answers `undefined`, and
 * undetermined when it answers anything else: the trap may make the field up, or forward what that `Object.prototype`
 * holds (a transparent `new Proxy(target, {})` over a target without the field does, under a polluted prototype). An
 * accessor that `Object.prototype` holds for `key` is never run, and the field is undetermined then too. Every Proxy
 * read is undetermined while this realm's `Object.prototype` holds a trap name the read relies on ({@link READ_TRAPS}).
 */
function undeterminedField(value: object, key: PropertyKey): { readonly reason: string; readonly remedy: string } | undefined {
  const field = typeof key === "symbol" ? key.toString() : `"${String(key)}"`;
  const plain = `Pass a plain object, or a Proxy whose target holds ${field} (a reactive or Immer-style object does).`;
  let proxied = false;
  let end: object = realmObjectPrototype;
  for (let holder: object | null = value; holder !== null; holder = capturedPrototypeOf(holder) as object | null) {
    if (capturedIsProxy(holder)) {
      const trap = inheritedReadTrap(); // before any of the Proxy's traps runs
      if (trap !== undefined) {
        return {
          reason: `Object.prototype holds "${trap}", which every Proxy handler without its own "${trap}" trap uses as one, so what it answers for ${field} cannot be trusted`,
          remedy: `Remove "${trap}" from Object.prototype (a prototype-pollution bug put it there), or pass a plain object.`
        };
      }
      proxied = true;
    }
    if (holder !== value && isObjectPrototype(holder)) {
      end = holder;
      break;
    }
    if (capturedDescriptor(holder, key) !== undefined) return undefined;
  }
  if (!proxied) return undefined;
  const inherited = capturedDescriptor(end, key);
  if (inherited !== undefined && !capturedHasOwn(inherited, "value")) {
    return { reason: `it has no property descriptor for ${field}, while Object.prototype holds ${field} as an accessor (a prototype-pollution bug put it there)`, remedy: plain };
  }
  if ((value as Record<PropertyKey, unknown>)[key] === undefined) return undefined;
  return inherited === undefined
    ? { reason: `it answers ${field} only through ${capturedIsProxy(value) ? "its" : "that Proxy's"} get trap, with no property descriptor behind it`, remedy: plain }
    : { reason: `it has no property descriptor for ${field}, while Object.prototype holds ${field} (a prototype-pollution bug put it there), so ${capturedIsProxy(value) ? "its" : "that Proxy's"} get trap's answer cannot be told from Object.prototype's`, remedy: plain };
}

/**
 * Rule R (lead rulings 192 and 249) for a request field whose value widens what a command gets, such as the variables a
 * container starts with: `key` of `value` as `ownField` reads it (the field the object holds itself or through its own
 * class or base object; a field only `Object.prototype` holds is absent), or, when only a Proxy's traps answer it
 * ({@link undeterminedField}), `refuse(message)` thrown, with a message that names `holder`, the field and what to pass
 * instead. Taking such an answer could hand the command a value a polluted `Object.prototype` holds; reading it as absent
 * would drop what the caller may have meant. Plain objects, class instances and `Object.create` bags are never refused,
 * and on a clean `Object.prototype` a transparent Proxy (one whose target holds its fields) reads as its target.
 */
export function restrictingRequestField<T extends object, K extends keyof T>(
  value: T,
  key: K,
  holder: string,
  refuse: (message: string) => Error
): T[K] | undefined {
  const undetermined = undeterminedField(value, key);
  if (undetermined !== undefined) {
    throw refuse(`${holder} ${capturedIsProxy(value) ? "is a Proxy" : "has a Proxy on its prototype chain"}, and ${undetermined.reason}. Omega refuses it rather than pass on a value Object.prototype may hold. ${undetermined.remedy}`);
  }
  return ownField(value, key);
}

/** A command's `env` and `envPassthrough` as {@link restrictingEnvironmentRequest} read them. It has no prototype. */
export interface OwnEnvironmentRequest {
  /** The caller's `env` entries: the map's own enumerable entries only. */
  readonly env?: Readonly<Record<string, string>>;
  /** The caller's `envPassthrough` names: an array's own elements only (a hole is skipped). */
  readonly envPassthrough?: readonly string[];
}

/**
 * The `env` and `envPassthrough` of a command or service request, read by rule R ({@link restrictingRequestField}), in an
 * object with no prototype: `env` as the map's own enumerable entries (an entry only `Object.prototype` holds is never
 * one of them), and `envPassthrough` as the array's own elements (a hole is skipped, never answered by
 * `Object.prototype`; any other iterable is taken as it iterates, as before). A field only `Object.prototype` holds is
 * absent. A Proxy that only its traps make answer either field, or an `env` map or `envPassthrough` list that is a Proxy
 * while this realm's `Object.prototype` holds a trap name, is refused with `refuse(message)`. On a clean
 * `Object.prototype` the result holds exactly the entries and names the plain reads gave.
 */
export function restrictingEnvironmentRequest(
  request: object,
  holder: string,
  refuse: (message: string) => Error
): OwnEnvironmentRequest {
  const source = request as Pick<OwnEnvironmentRequest, "env" | "envPassthrough">;
  const copy = Object.create(null) as { env?: Readonly<Record<string, string>>; envPassthrough?: readonly string[] };
  const env = restrictingRequestField(source, "env", holder, refuse);
  const envPassthrough = restrictingRequestField(source, "envPassthrough", holder, refuse);
  for (const [name, list] of [["env", env], ["envPassthrough", envPassthrough]] as const) {
    const trap = list !== null && typeof list === "object" && capturedIsProxy(list) ? inheritedReadTrap() : undefined;
    if (trap !== undefined) {
      throw refuse(`${holder}'s "${name}" is a Proxy, and Object.prototype holds "${trap}", which every Proxy handler without its own "${trap}" trap uses as one, so the entries it reports cannot be trusted. Omega refuses it rather than pass on a value Object.prototype may hold. Remove "${trap}" from Object.prototype (a prototype-pollution bug put it there), or pass a plain ${name === "env" ? "object" : "array"}.`);
    }
  }
  if (env !== undefined) copy.env = ownEnvironmentMap(env);
  if (envPassthrough !== undefined && envPassthrough !== null) copy.envPassthrough = ownListItems(envPassthrough); // null: none, as before
  return copy;
}

/**
 * The items of a list as the list holds them: an array's own elements in index order (a hole is skipped, where `for...of`
 * would read `Object.prototype[index]`), any other iterable as it iterates.
 */
export function ownListItems<T>(list: Iterable<T>): T[] {
  if (!capturedIsArray(list)) return [...list];
  const items: T[] = [];
  const array = list as readonly T[];
  for (let index = 0; index < array.length; index += 1) if (capturedHasOwn(array, index)) items.push(array[index] as T);
  return items;
}
