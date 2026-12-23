// `--shard <index>/<count>` of the docs runners: one CI job's part of a list. The parts of one count hold every item
// exactly once, whatever the list is, so a new page or test file always falls in one of them.

/** `"2/5"` as `{ index: 2, count: 5 }`; throws on anything that is not one of `count` parts. */
export function parseShard(value) {
  const [, index, count] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? "") ?? []).map(Number);
  if (!(index <= count)) {
    throw new Error(`--shard needs <index>/<count>, such as 2/5, not ${JSON.stringify(value)}`);
  }
  return { index, count };
}

/** The items of `shard`: every `count`th one, so that slow neighbours are spread over the jobs. */
export function shardOf(items, shard) {
  return shard === undefined
    ? items
    : items.filter((_, position) => position % shard.count === shard.index - 1);
}
