/**
 * What the user's request says about changing tests: it asks for it ("update the cart tests", "change the total in
 * cart.test.js"), forbids it ("fix it without changing the tests"), or neither. The fast verify gate's test-file rule
 * (turn-test-files.ts) reads it before it tells the user that a changed test proves little.
 *
 * It reads one clause at a time: a verb, the words before it (is it negated?) and its object (is that a test?). "don't
 * forget to update the tests" asks for the change, and "don't worry about changing the tests" does neither. A request to
 * get a failing test green ("fix the failing tests", "make the tests pass") is a request to fix the code, so it does not
 * count as asking for test changes. Anything unclear is "none".
 */
import { isTestFilePath } from "./tui/red-green-mutation.js";

export type TestChangeRequest = "asked" | "forbidden" | "none";

/** Verbs that ask for more tests; they do not ask to change the ones that exist. */
const ADDS = /^(?:add|write|create|extend|improve|expand|increase)$/u;
const CHANGES =
  /^(?:accept|adapt|adjust|alter|bump|change|clean|comment|convert|correct|delete|disable|drop|edit|enable|format|lint|loosen|mark|merge|migrate|mock|modify|move|parametri[sz]e|port|reduce|refactor|reformat|refresh|regenerate|relax|remove|rename|reorder|replace|restore|revert|rewrite|set|shorten|simplify|skip|split|swap|switch|tidy|tighten|tweak|unskip|update)$/u;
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
/** A long paste without punctuation is one clause: only the words close to the verb can negate it. */
const MAX_LEAD_WORDS = 24;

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

/** What is wrong with the test itself, so "fix the flaky test" asks to change it. */
const TEST_FAULT =
  /^(?:flak(?:y|e|iness)|typos?|spelling|wording|names?|naming|titles?|descriptions?|comments?|indentation|format(?:ting)?|style|imports?|lint(?:er|ing)?|types?|mocks?|stubs?|wrong|incorrect|outdated|stale|obsolete|expected|timeouts?|slow|duplicated?s?|setup|teardown|syntax)$/u;
const INSIDE = /^(?:in|of|inside|within|across|from)$/u;
/** "make the tests pass" asks for working code; "make the test stricter" asks for another test. */
const TEST_RESULT =
  /^(?:pass(?:es|ing)?|green|work(?:s|ing)?|succeed|run|go|happy|compile|build|load|finish|complete|stop|not|and|or|again|ok|fails?|failed|exits?)$/u;

const OTHER_FILE = /\w\.[a-z]\w*$/iu;

const isTestPath = (word: string): boolean => /[./]/u.test(word) && isTestFilePath(word);
const isTest = (word: string, before: string | undefined): boolean =>
  isTestPath(word) || (TEST_NOUN.test(word) && !COMMAND_HEAD.test(before ?? ""));

/** Do these words say the thing at fault is the test's own, and not only that a test fails? */
function faultIsInTheTest(object: readonly string[], test: string, next: string): boolean {
  if (object.some((word) => FAILING.test(word))) return false;
  // "fix the test setup", "fix the test expectation"
  if (TEST_FAULT.test(next) || TEST_NOUN.test(next)) return true;
  if (
    object.every((word) => DETERMINER.test(word)) &&
    !/^(?:[\w-]+-)?(?:tests?|specs?)$/iu.test(test)
  )
    return true;
  const fault = object.findIndex((word) => TEST_FAULT.test(word));
  if (fault === -1) return false;
  const after = object.slice(fault + 1);
  const inside = lastIndexWhere(after, (word) => INSIDE.test(word));
  return inside === -1
    ? !after.some((word) => DETERMINER.test(word))
    : !after.slice(inside).some((word) => word === "for" || OTHER_FILE.test(word));
}

/** The words between a verb and the test it acts on, and the words after that test. */
function testObject(
  words: readonly string[],
  verb: number,
):
  | { readonly object: readonly string[]; readonly test: string; readonly next: string }
  | undefined {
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
    return TEST_IS_SUBJECT.test(next) ? undefined : { object, test: word, next };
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
  const found = testObject(words, verb);
  if (found === undefined) return undefined;
  const near = words.slice(Math.max(0, verb - MAX_LEAD_WORDS), verb);
  const start = lastIndexWhere(
    near,
    (before, index) =>
      /^(?:and|but|then|so|while|plus)$/u.test(before) &&
      !/^(?:go|try)$/u.test(near[index - 1] ?? ""),
  );
  const lead = near.slice(start + 1).join(" ");
  const { object, test, next } = found;
  if (NEGATED.test(lead) && !ASKS_ALL_THE_SAME.test(lead)) {
    return FORBIDDEN_CHANGE.test(word) &&
      FORBIDS.test(lead) &&
      !DESCRIBES.test(lead) &&
      !(word === "updating" && DESCRIBES_AN_UPDATE.test(lead)) &&
      object.every((item) => DETERMINER.test(item)) &&
      !isTestPath(test) &&
      !LIMITS_THE_BAN.test(next)
      ? "forbids"
      : undefined;
  }
  const before = words[verb - 1] ?? "";
  if (BEFORE_NOUN.test(before) || COMMAND_HEAD.test(before) || INSIDE.test(object[0] ?? ""))
    return undefined;
  if (ADDS.test(word)) return "adds";
  if (CHANGES.test(word)) return "changes";
  if (/^(?:fix|repair)$/u.test(word))
    return faultIsInTheTest(object, test, next) ? "changes" : undefined;
  if (word === "make" && next !== "" && !TEST_RESULT.test(next))
    return object.length > 0 || isTestPath(test) ? "changes" : undefined;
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
        .map((word) => (isTestPath(word) ? word : word.toLowerCase())),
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
