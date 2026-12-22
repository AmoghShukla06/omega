/**
 * forbidden-names.ts — the one reading of `SandboxAntiLeakPolicy.forbiddenNames`, for the sandbox and for whatever must agree
 * with it: a search, a diff, a file loader.
 */

/** The last part of a name that marks a template, which holds no real values: `.env.example`, `.env.local.sample`. */
const TEMPLATE_ENDINGS: ReadonlySet<string> = new Set(["example", "sample", "template", "dist"]);

/** Whether an entry such as `.env.*` stands for every name that goes on after its dot, rather than for one name. */
export function isForbiddenNameFamily(entry: string): boolean {
  return entry.endsWith(".*");
}

/** The variants people use, for a shell line: `.env.local`, `.env.production` and the like. */
const USUAL_VARIANTS: readonly string[] = [
  ...["local", "dev", "development", "test", "staging"],
  ...["prod", "production", "preview", "ci"],
];

/**
 * The names a command may not contain. A word of a command is not always a file: `.env.PORT` can be a jq filter. So an entry such
 * as `.env.*` stands there for its usual variants only, each also with `.local` after it.
 */
export function forbiddenNamesInCommands(entries: readonly string[]): readonly string[] {
  return entries.flatMap((entry) =>
    isForbiddenNameFamily(entry)
      ? USUAL_VARIANTS.flatMap((variant) => [
          `${entry.slice(0, -1)}${variant}`,
          `${entry.slice(0, -1)}${variant}.local`,
        ])
      : [entry],
  );
}

/**
 * The test for one file or folder name against `forbiddenNames`. An entry is one name, or a name and `.*`: `.env.*` is
 * `.env.local` and `.env.production.local`, not `.envrc`, and not a template (a last part of `example`, `sample`, `template` or
 * `dist`, in any case). An entry that is neither could never match, so it is an error rather than a rule that does nothing.
 * `ignoreCase` is for a disk that opens the same file under another spelling.
 */
export function createForbiddenNameTest(
  entries: readonly string[],
  ignoreCase: boolean = process.platform === "darwin" || process.platform === "win32",
): (name: string) => boolean {
  const comparable = (name: string): string => (ignoreCase ? name.toLowerCase() : name);
  const names = new Set<string>();
  const families: string[] = [];
  for (const entry of entries) {
    const name = isForbiddenNameFamily(entry) ? entry.slice(0, -2) : entry;
    if (name === "" || name === "." || name === ".." || /[\\/*]/u.test(name))
      throw new Error(
        `Sandbox antiLeak.forbiddenNames takes single file or folder names, and a name with ".*" after it, not ${JSON.stringify(entry)}; use forbiddenPaths for a path.`,
      );
    if (name === entry) names.add(comparable(name));
    else families.push(comparable(`${name}.`));
  }
  return (name) => {
    const wanted = comparable(name);
    if (names.has(wanted)) return true;
    if (!families.some((family) => wanted.startsWith(family))) return false;
    return !TEMPLATE_ENDINGS.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
  };
}
