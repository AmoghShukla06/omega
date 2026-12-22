/**
 * What the user's request says about changing tests: it asks for it ("update the cart tests"), forbids it ("fix it without changing the tests"), or neither. The fast verify gate's test-file rule
 * (turn-test-files.ts) reads it before it tells the user that a changed test proves little.
 *
 * It reads one clause at a time: a verb, the words before it (is it negated?) and its object (is that a test?). "don't
 * forget to update the tests" asks for the change, and "don't worry about changing the tests" does neither. "Fix the
 * failing tests" is a request to fix the code. Anything unclear is "none".
 */
export type TestChangeRequest = "asked" | "forbidden" | "none";

/** Verbs that ask for more tests; they do not ask to change the ones that exist. */
const ADDS = /^(?:add|write|create|extend|improve|expand|increase)$/u;
const CHANGES =
  /^(?:accept|convert|delete|migrate|move|refactor|regenerate|remove|rename|rewrite|split|update)$/u;
const FORBIDDEN_CHANGE =
  /^(?:(?:chang|rewrit|updat)(?:e|ing)|(?:edit|modify|touch|alter|weaken)(?:ing)?)$/u;

const TEST_NOUN =
  /^(?:[\w-]+-)?(?:tests?|specs?|fixtures?|snapshots?|coverage|assertions?|expectations?)$/iu;
/** `npm test` is a command, not a test someone can change. */
const COMMAND_HEAD = /^(?:npm|pnpm|yarn|bun|deno|node|make|cargo|go|dotnet|mvn|gradle|run)$/u;
const FAILING = /^(?:fail(?:s|ed|ing|ures?)?|broken|breaks?|broke|breaking|red)$/u;
/** A word that ends the verb's object: another clause starts, or the sentence gives its reason. */
const OBJECT_ENDS =
  /^(?:and|but|then|so|to|until|till|that|which|while|without|not|never|don't|if|when|because|since|as|whenever|per|using|against|fails?|failed|breaks?|broke)$/u;
/** A word after the test noun that makes it a subject: "the total the tests expect". */
const TEST_IS_SUBJECT =
  /^(?:expects?|needs?|wants?|requires?|catch(?:es)?|caught|fails?|failed|complains?|flags?|says?|reports?|breaks?|broke)$/u;
/** "this change broke the tests": the word is a noun, not a request. */
const BEFORE_NOUN =
  /^(?:the|a|an|this|that|my|your|our|his|her|their|its|last|latest|recent|previous|every|any|each|some|is|are|was|were|be|of)$/u;
const MAX_OBJECT_WORDS = 8;

const NEGATED =
  /\b(?:don't|do not|not|never|without|no|nor|cannot|can't|won't|shouldn't|mustn't)\b/u;
/** Negated words that ask all the same: "never forget to update", "why don't you update". */
const ASKS_ALL_THE_SAME =
  /\bwhy (?:don't|do not|not)\b|\b(?:don't|do not|not|never|without) (?:ever )?(?:forget|forgetting|hesitate|fail|neglect)\b/u;
/** The clause up to the verb is a plain "do not": nothing between the negation and the verb changes its meaning. */
const FORBIDS =
  /(?:^|\s)(?:don't|do not|never|not|without|no)(?: (?:want|you|anyone|to|ever|even|also|please|directly|manually|actually|try|attempt|go|start|dare|(?:go|try) and))*$/u;
/** "the script does not update the snapshots", "if you don't update the tests": a statement, not an instruction. */
const DESCRIBES =
  /\b(?:does|did|has|have|had|is|are|was|were|could|would) not\b|\b(?:we|they|it|i) (?:don't|do not|never|not)\b(?! want)|\b(?:if|when|unless|because|since|whenever) (?:you|we|they|i|it)\b/u;
/** "the API was renamed without updating the tests" tells what happened. */
const DESCRIBES_AN_UPDATE = /\b(?:\w+ed|was|were) (?:\S+ )*without$/u;
const DETERMINER = /^(?:any|all|the|a|an|existing|of|my|our|its|your|these|those|this)$/u;
/** "don't change the tests unless they are wrong", "do not change the tests only". */
const LIMITS_THE_BAN = /^(?:unless|until|only|alone)$/u;
const LEAVES_TESTS_ALONE =
  /(?<!\b(?:don't|do not|never|not) )\b(?:leave|keep) (?:the )?(?:existing )?tests? (?:files? )?(?:alone|as (?:is|they are)|unchanged|untouched)\b/u;

const OTHER_FILE = /\w\.[a-z]\w*$/iu;

const isTest = (word: string, before: string | undefined): boolean =>
  TEST_NOUN.test(word) && !COMMAND_HEAD.test(before ?? "");

/** The words between a verb and the test it acts on, and the words after that test. */
function testObject(
  words: readonly string[],
  verb: number,
): { readonly object: readonly string[]; readonly next: string } | undefined {
  for (let index = verb + 1; index <= verb + 1 + MAX_OBJECT_WORDS; index += 1) {
    const word = words[index];
    if (word === undefined || OBJECT_ENDS.test(word)) return undefined;
    const object = words.slice(verb + 1, index);
    // "update cart.js for the tests", "change the code for the failing tests": the tests are the reason.
    if (
      object.includes("for") &&
      (FAILING.test(word) || object.some((item) => OTHER_FILE.test(item)))
    )
      return undefined;
    if (!isTest(word, words[index - 1])) continue;
    const rest = words.slice(index + 1);
    const next = (/^(?:files?|suite)$/u.test(rest[0] ?? "") ? rest[1] : rest[0]) ?? "";
    return TEST_IS_SUBJECT.test(next) ? undefined : { object, next };
  }
  return undefined;
}

function lastIndexWhere(
  words: readonly string[],
  test: (word: string, index: number) => boolean,
): number {
  return words.reduce((last, word, index) => (test(word, index) ? index : last), -1);
}

type Reading = "adds" | "changes" | "forbids" | undefined;

function readVerb(words: readonly string[], word: string, verb: number): Reading {
  const start = lastIndexWhere(
    words.slice(0, verb),
    (before, index) =>
      /^(?:and|but|then|so|while|plus)$/u.test(before) &&
      !/^(?:go|try)$/u.test(words[index - 1] ?? ""),
  );
  const lead = words.slice(start + 1, verb).join(" ");
  const found = testObject(words, verb);
  if (found === undefined) return undefined;
  const { object, next } = found;
  if (NEGATED.test(lead) && !ASKS_ALL_THE_SAME.test(lead)) {
    return FORBIDDEN_CHANGE.test(word) &&
      FORBIDS.test(lead) &&
      !DESCRIBES.test(lead) &&
      !(word === "updating" && DESCRIBES_AN_UPDATE.test(lead)) &&
      object.every((item) => DETERMINER.test(item)) &&
      !LIMITS_THE_BAN.test(next)
      ? "forbids"
      : undefined;
  }
  const before = words[verb - 1] ?? "";
  if (BEFORE_NOUN.test(before) || COMMAND_HEAD.test(before)) return undefined;
  if (ADDS.test(word)) return "adds";
  if (CHANGES.test(word)) return "changes";
  return undefined;
}

export function readTestChangeRequest(request: string): TestChangeRequest {
  const clauses = request
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/\b(do)nt\b/giu, "$1n't")
    .split(/[,;!?()\u2014]+|[.:](?=\s|$)|\s-\s|\n\s*(?=[-*\n]|\d+\.)/u)
    .map((clause) =>
      clause
        .split(/\s+/u)
        .map((word) => word.replace(/^["'`@*[{<]+|["'`*\]}>]+$/gu, ""))
        .filter((word) => word.length > 0)
        .map((word) => word.toLowerCase()),
    );
  const readings = new Set<Reading>();
  for (const words of clauses) {
    for (const [index, word] of words.entries()) readings.add(readVerb(words, word, index));
    if (LEAVES_TESTS_ALONE.test(words.join(" "))) readings.add("forbids");
  }
  // "update the cart tests, but don't touch the snapshots": some test changes were asked for.
  if (readings.has("changes")) return "asked";
  if (readings.has("forbids")) return "forbidden";
  return readings.has("adds") ? "asked" : "none";
}
