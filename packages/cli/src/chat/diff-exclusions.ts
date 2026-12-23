import { realpathSync } from "node:fs";
import path from "node:path";
import { createForbiddenNameTest, isForbiddenNameFamily } from "@omega/core";
import {
  CHAT_FORBIDDEN_NAMES,
  CHAT_FORBIDDEN_PATHS,
  chatForbiddenPaths,
} from "./sandbox-policy.js";

/** The protected workspace paths as a diff for a model names them; `.git` and Omega's own state never belong to one. */
export const CHAT_DIFF_LEFT_OUT = [...new Set([...CHAT_FORBIDDEN_PATHS, ...CHAT_FORBIDDEN_NAMES])]
  .filter((entry) => entry !== ".git" && entry !== ".omega")
  .sort()
  .join(", ");

const forbiddenName = createForbiddenNameTest(CHAT_FORBIDDEN_NAMES);

/** Whether `file_read` refuses a path of the workspace, with `/` separators, for one of its names. */
export function hasChatForbiddenName(file: string): boolean {
  return file.split("/").some(forbiddenName);
}

/**
 * Git pathspecs that leave chat's protected paths out of a diff run in `workspaceRoot`. A diff that goes into a model prompt
 * is read by git, not by the sandbox, so it needs the same list `file_read` is checked against ({@link chatForbiddenPaths}).
 * A path is left out whether or not it exists now, because a diff also shows deleted lines. The names protected at
 * any depth are left out at any depth, as `file_read` refuses them.
 */
export function chatDiffExclusions(workspaceRoot: string): string[] {
  const root = path.resolve(workspaceRoot);
  const real = (target: string): string => {
    try {
      return realpathSync(target);
    } catch {
      return target;
    }
  };
  const realRoot = real(root);
  const inside = (base: string, target: string): string[] => {
    const relative = path.relative(base, target);
    return relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
      ? []
      : [relative.split(path.sep).join("/")];
  };
  const protectedPaths = chatForbiddenPaths(root).flatMap((entry) => {
    const absolute = path.resolve(root, entry);
    return [...inside(root, absolute), ...inside(realRoot, real(absolute))];
  });
  // git compares names as stored; on a disk that ignores case, another spelling is the same file.
  const icase = process.platform === "darwin" || process.platform === "win32" ? ",icase" : "";
  const above = root.split(path.sep);
  return [
    ...(above.includes("secrets") ? [] : [`:(top,exclude,literal${icase})secrets`]),
    ...[...new Set(protectedPaths)]
      .filter((entry) => entry !== ".git")
      .map((entry) => `:(exclude,literal${icase})${entry}`),
    // git never tracks a `.git`. A pattern matches whole paths, so a folder's files need their own.
    ...CHAT_FORBIDDEN_NAMES.filter(
      (name) => name !== ".git" && !isForbiddenNameFamily(name),
    ).flatMap((name) =>
      [`**/${name}`, `**/${name}/**`].flatMap((pattern) => [
        `:(exclude,glob${icase})${pattern}`,
        // A workspace inside a larger repository: the diff can show the rest of it too.
        ...(above.includes(name) ? [] : [`:(top,exclude,glob${icase})${pattern}`]),
      ]),
    ),
  ];
}

/** Above this many files the names are too long a command line, so the templates are left out with them. */
const LISTED_FILES_MAX = 500;

/**
 * {@link chatDiffExclusions} with the files that an entry such as `.env.*` protects. A git pattern cannot except the templates, so
 * git first lists the changed files that match the entry: `changedNames` runs the diff's own arguments with
 * `--name-only -z --no-renames --no-relative` and these pathspecs. When it cannot, the templates are left out too.
 */
export async function chatDiffPathspecs(
  workspaceRoot: string,
  changedNames: (pathspecs: readonly string[]) => Promise<string | undefined>,
): Promise<string[]> {
  const above = path.resolve(workspaceRoot).split(path.sep);
  const icase = process.platform === "darwin" || process.platform === "win32" ? ",icase" : "";
  const patterns = CHAT_FORBIDDEN_NAMES.filter(isForbiddenNameFamily).flatMap((name) => [
    `**/${name}`,
    `**/${name}/**`,
  ]);
  const listed = await changedNames(patterns.map((entry) => `:(top,glob${icase})${entry}`)).catch(
    () => undefined,
  );
  const files = listed
    ?.split("\0")
    .filter((file) => file.split("/").some((name) => forbiddenName(name) && !above.includes(name)));
  return [
    ...chatDiffExclusions(workspaceRoot),
    ...(files === undefined || files.length > LISTED_FILES_MAX
      ? patterns.map((entry) => `:(top,exclude,glob${icase})${entry}`)
      : files.map((file) => `:(top,exclude,literal)${file}`)),
  ];
}

/** The options {@link chatDiffPathspecs} needs its listing made with, after the diff's own revisions. */
export const CHANGED_NAMES_OPTIONS: readonly string[] = [
  ...["--name-only", "-z", "--no-renames"],
  ...["--no-relative", "--no-ext-diff", "--"],
];
