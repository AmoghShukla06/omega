// Round 11 (S6): a refusal prints one full command per choice, each pasteable as printed, built from the invocation's own arguments
// (`omega deploy` and the argv after it, each word shell-quoted the way every printed command is). No <...> placeholder is printed.

import { maskForDisplay } from "./display-cut.js";

/** One word as a POSIX shell reads it back: bare when it is plain, else single-quoted. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * `omega deploy <args>` as one pasteable line, or undefined when it cannot be printed to run: an argument holds a control character, or
 * `same` (the invocation's redactor test) says printing it would mask part of it, so the printed line would run something else.
 */
export function deployCommandLine(args: readonly string[], same: (text: string) => boolean = () => true): string | undefined {
  if (args.some((arg) => /[\u0000-\u001f\u007f-\u009f]/u.test(arg) || !same(arg))) return undefined;
  return ["omega deploy", ...args.map(shellWord)].join(" ");
}

/** `args` with `--secret NAME` for each of `names` added after the last --secret it already passes, or at its end when it passes none. */
export function withSecretFlags(args: readonly string[], names: readonly string[]): string[] {
  const added = names.flatMap((key) => ["--secret", key]);
  let at = -1;
  args.forEach((arg, index) => {
    if (arg === "--secret" && index + 1 < args.length) at = index + 1;
    else if (arg.startsWith("--secret=")) at = index;
  });
  return at === -1 ? [...args, ...added] : [...args.slice(0, at + 1), ...added, ...args.slice(at + 1)];
}

/** Leave out the named `--secret` flags, preserving the spelling and position of every other argument. */
export function withoutSecretFlags(args: readonly string[], omit: ReadonlySet<string>): readonly string[] {
  if (omit.size === 0) return args;
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--secret" && omit.has(args[index + 1] ?? "")) { index += 1; continue; }
    if (arg.startsWith("--secret=") && omit.has(arg.slice("--secret=".length))) continue;
    kept.push(arg);
  }
  return kept;
}

/** `args` without each of `flags` (`--flag value` and `--flag=value`; a flag in `bare` takes no value). */
export function withoutFlags(args: readonly string[], flags: readonly string[], bare: ReadonlySet<string>): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!, flag = flags.find((name) => arg === name || arg.startsWith(`${name}=`));
    if (flag === undefined) { kept.push(arg); continue; }
    if (arg === flag && !bare.has(flag)) index += 1;
  }
  return kept;
}

const CONFIRM = " Repeat with --yes to confirm.";

/**
 * A local scale or rollback refusal for lack of --yes, as printed: its reason, then `To confirm:` and this command with --yes.
 * Any other message is returned as it is. The message can carry free text (with --yes, Docker's stderr for a rollback's image
 * inspection), so it is masked whole for registered values before the sentence is cut (census re-cut): a value that
 * straddles the sentence is replaced whole, the masked text does not end with it, and the masked text is returned uncut.
 */
export function withConfirmCommand(message: string, args: readonly string[], same?: (text: string) => boolean): string {
  const redeployRevision = args[0] === "redeploy" && args.some((word) => word === "--revision" || word.startsWith("--revision="));
  if (!message.endsWith(CONFIRM) || (!redeployRevision && !["scale", "rollback"].includes(args[0] ?? "")) || !args.includes("--local-docker")) return message;
  const masked = maskForDisplay(message);
  const command = masked.endsWith(CONFIRM) ? deployCommandLine([...args, "--yes"], same) : undefined;
  return command === undefined ? masked : `${masked.slice(0, -CONFIRM.length)}\nTo confirm: ${command}`;
}
