export interface SkillMention {
  readonly name: string;
  readonly args?: string;
}

/** Resolve a bare `@skill` invocation without confusing file-shaped @path mentions for skills. */
export function resolveSkillMention(
  line: string,
  names: readonly string[],
): SkillMention | undefined {
  const match = /^@([a-z0-9][a-z0-9_-]*)(?:\s+(.+))?$/iu.exec(line);
  if (match === null) return undefined;
  const name = names.find((candidate) => candidate.toLowerCase() === match[1]!.toLowerCase());
  if (name === undefined) return undefined;
  const args = match[2]?.trim();
  return args === undefined || args.length === 0 ? { name } : { name, args };
}
