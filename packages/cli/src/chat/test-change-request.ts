/**
 * What the user's request says about changing tests: it asks for it ("update the cart tests", "change the total in
 * cart.test.js"), forbids it ("fix it without changing the tests"), or neither. The fast verify gate's test-file rule
 * (turn-test-files.ts) reads it before it tells the user that a changed test proves little.
 *
 * It reads one clause at a time: a verb, the words before it (is it negated?) and its object (is that a test?). "don't
 * forget to update the tests" asks for the change, and "don't worry about changing the tests" does neither. A request to
 * get a failing test green ("fix the failing tests", "make the tests pass") is a request to fix the code, so it does not
 * count as asking for test changes. One "do not" covers every verb and object of a list ("do not edit, remove, or skip
 * the tests"), and is never read as leave to do one of them. Anything unclear is "none".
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
/** Words a ban may put before the test: "do not change anything in the unit tests". */
const BAN_OBJECT =
  /^(?:anything|files?|code|in|inside|under|within|unit|integration|e2e|failing)$/u;
/** "don't change the tests unless they are wrong", "do not change the tests only". */
const LIMITS_THE_BAN = /^(?:unless|until|only|alone)$/u;
/** The words between the verbs of one list: "edit, remove, or even skip". */
const LIST_WORD = /^(?:and|or|nor)$/u;
const LIST_FILLER = /^(?:even|ever|otherwise|also)$/u;
/** Verbs that say nothing without an object, so after "do not edit," the next verb goes on with the same list. */
const NEEDS_OBJECT =
  /^(?:add|alter|change|delete|disable|edit|modify|move|remove|rename|replace|rewrite|skip|touch|update|weaken)$/u;
/** A clause that stops at its own negation: "do not, under any circumstances, edit …". */
const BARE_NEGATION = /(?:\b(?:do|must|should|may) not|\bdon't|\bnever)$/u;
const CONDITION = /\b(?:if|when|unless|whether|why)\b/u;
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
const TEST_FOLDER = /(?:^|\/)(?:tests?|specs?|__tests__|e2e)\/$/iu;
const isTest = (word: string, before: string | undefined): boolean =>
  isTestPath(word) ||
  TEST_FOLDER.test(word) ||
  (TEST_NOUN.test(word) && !COMMAND_HEAD.test(before ?? ""));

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

/** The plain form of a verb this file knows: "removing" is "remove". */
function verbOf(word: string): string | undefined {
  const stem = word.slice(0, -3);
  const forms = word.endsWith("ing") ? [word, stem, `${stem}e`, stem.slice(0, -1)] : [word];
  return forms.find(
    (form) => ADDS.test(form) || CHANGES.test(form) || /^(?:touch|weaken)$/u.test(form),
  );
}
const isVerb = (word: string): boolean =>
  verbOf(word) !== undefined || /^(?:fix|repair|make|leave|keep)$/u.test(word);

/** The verbs that share one object with the verb at `verb`: "edit or remove or even skip". */
function verbList(words: readonly string[], verb: number): { start: number; end: number } {
  let start = verb;
  let end = verb;
  while (verb - start < MAX_LEAD_WORDS) {
    let before = start - 1;
    while (LIST_FILLER.test(words[before] ?? "")) before -= 1;
    const previous = before - 1;
    if (!LIST_WORD.test(words[before] ?? "") || verbOf(words[previous] ?? "") === undefined) break;
    if (BEFORE_NOUN.test(words[previous - 1] ?? "")) break;
    start = previous;
  }
  while (end - verb < MAX_LEAD_WORDS && LIST_WORD.test(words[end + 1] ?? "")) {
    let after = end + 2;
    while (LIST_FILLER.test(words[after] ?? "")) after += 1;
    if (verbOf(words[after] ?? "") === undefined) break;
    end = after;
  }
  return { start, end };
}

/** The words before `verb` that can still change what it means. */
function leadWords(words: readonly string[], verb: number): readonly string[] {
  const near = words.slice(Math.max(0, verb - MAX_LEAD_WORDS), verb);
  const start = lastIndexWhere(
    near,
    (before, index) =>
      /^(?:and|but|then|so|while|plus)$/u.test(before) &&
      !/^(?:go|try)$/u.test(near[index - 1] ?? ""),
  );
  return near.slice(start + 1);
}

const isNegated = (lead: string): boolean => NEGATED.test(lead) && !ASKS_ALL_THE_SAME.test(lead);

interface Reading {
  readonly says: "adds" | "changes" | "forbids";
  /** The kind of test file it names: `test`, `snapshot`, `fixture`, … */
  readonly kind: string;
  /** The change takes something out of the tests, or out of their folder: "move the helper out of the tests folder". */
  readonly around?: "tests" | "folder" | undefined;
}

function kindOf(test: string): string {
  if (/[./]/u.test(test)) return "test";
  return (test.toLowerCase().split("-").at(-1) ?? "").replace(/s$/u, "").replace("spec", "test");
}

/** Does the negation before this list of verbs forbid what they do to the tests? */
function readBan(
  words: readonly string[],
  list: { start: number; end: number },
): Reading | undefined {
  const found = testObject(words, list.end);
  if (found === undefined) return undefined;
  const lead = leadWords(words, list.start);
  const verbs = words.slice(list.start, list.end + 1);
  // "do not edit the source or change the tests": the ban is the one on the first verb.
  const first = lead.findIndex((word) => verbOf(word) !== undefined);
  const ban = (LIST_WORD.test(lead.at(-1) ?? "") && first > 0 ? lead.slice(0, first) : lead).join(
    " ",
  );
  const text = lead.join(" ");
  // "do not change the docs or the tests": the words after the last "or" are about the tests.
  const { object, test, next } = found;
  const about = object.slice(lastIndexWhere(object, (word) => LIST_WORD.test(word)) + 1);
  const forbids =
    verbs.some((word) => FORBIDDEN_CHANGE.test(word)) &&
    FORBIDS.test(ban) &&
    !DESCRIBES.test(text) &&
    !(verbs.includes("updating") && DESCRIBES_AN_UPDATE.test(text)) &&
    about.every((word) => DETERMINER.test(word) || BAN_OBJECT.test(word)) &&
    !LIMITS_THE_BAN.test(next);
  if (!forbids) return undefined;
  return { says: "forbids", kind: kindOf(test) };
}

function readVerb(words: readonly string[], word: string, verb: number): Reading | undefined {
  if (verbOf(word) !== undefined) {
    const list = verbList(words, verb);
    if (isNegated(leadWords(words, list.start).join(" "))) return readBan(words, list);
  }
  const found = testObject(words, verb);
  if (found === undefined || isNegated(leadWords(words, verb).join(" "))) return undefined;
  const { object, test, next } = found;
  const before = words[verb - 1] ?? "";
  if (BEFORE_NOUN.test(before) || COMMAND_HEAD.test(before) || INSIDE.test(object[0] ?? ""))
    return undefined;
  const folder = TEST_FOLDER.test(test) || /^(?:folder|directory|dir)$/u.test(next);
  const movesOut =
    (folder || !isTestPath(test)) && object.some((item) => /^(?:out|from|into)$/u.test(item));
  const around = movesOut ? (folder ? "folder" : "tests") : undefined;
  const reading = (says: "adds" | "changes"): Reading => ({ says, kind: kindOf(test), around });
  if (ADDS.test(word)) return reading("adds");
  if (CHANGES.test(word)) return reading("changes");
  if (/^(?:fix|repair)$/u.test(word))
    return faultIsInTheTest(object, test, next) ? reading("changes") : undefined;
  if (word === "make" && next !== "" && !TEST_RESULT.test(next))
    return object.length > 0 || isTestPath(test) ? reading("changes") : undefined;
  return undefined;
}

/** What the next words after a comma go on with: a bare negation, a list of verbs, or a list of objects. */
type Unfinished = "negation" | "verbs" | "objects" | undefined;

function unfinished(words: readonly string[]): Unfinished {
  const tail = words.slice(-MAX_LEAD_WORDS);
  const text = tail.join(" ");
  if (!isNegated(text) || DESCRIBES.test(text)) return undefined;
  if (BARE_NEGATION.test(text)) return CONDITION.test(text) ? undefined : "negation";
  while (LIST_WORD.test(tail.at(-1) ?? "") || LIST_FILLER.test(tail.at(-1) ?? "")) tail.pop();
  const last = tail.length - 1;
  const lead = (index: number): string => leadWords(tail, verbList(tail, index).start).join(" ");
  if (verbOf(tail[last] ?? "") !== undefined && FORBIDS.test(lead(last))) return "verbs";
  return tail.some((word, index) => verbOf(word) !== undefined && FORBIDS.test(lead(index)))
    ? "objects"
    : undefined;
}

/**
 * After "do not <verb>,": does the verb that comes next go on with the same list? "do not edit, delete tests" does; "do
 * not refactor, update the tests instead" starts a request.
 */
function sharesObject(
  last: readonly string[],
  link: string | undefined,
  rest: readonly string[],
): boolean {
  const verb =
    last
      .map(verbOf)
      .filter((found) => found !== undefined)
      .at(-1) ?? "";
  return (
    link === "or" ||
    link === "nor" ||
    rest.length === 1 ||
    (LIST_WORD.test(rest[1] ?? "") && verbOf(rest[2] ?? "") !== undefined) ||
    NEEDS_OBJECT.test(verb)
  );
}

/** Only a test and the words that point at it: "the tests", "any snapshot files". */
function isBareTest(words: readonly string[]): boolean {
  const test = words.findIndex((word, index) => isTest(word, words[index - 1]));
  if (test === -1 || !words.slice(0, test).every((word) => DETERMINER.test(word))) return false;
  const rest = words.slice(test + 1);
  const after = /^(?:files?|suite|folder|directory)$/u.test(rest[0] ?? "") ? rest[1] : rest[0];
  return after === undefined || LIST_WORD.test(after);
}

/**
 * The clauses of one sentence. A comma ends a clause, except inside what one negation covers: "do not edit, remove, or
 * skip the tests", "do not, under any circumstances, edit the tests", "do not touch the docs, the tests, or the config".
 */
function sentenceClauses(parts: readonly (readonly string[])[]): readonly (readonly string[])[] {
  const clauses: string[][] = [];
  let open: Unfinished;
  let skipped = false;
  let listing = false; // two verbs of the list are already there
  for (const part of parts) {
    const joined = LIST_WORD.test(part[0] ?? "");
    const rest = part.slice(joined ? 1 : 0);
    while (LIST_FILLER.test(rest[0] ?? "")) rest.shift();
    const startsWithVerb = verbOf(rest[0] ?? "") !== undefined;
    const last = clauses.at(-1);
    const goesOn: boolean =
      last !== undefined &&
      ((open !== undefined && isBareTest(rest)) ||
        (open === "negation" && startsWithVerb && (skipped || rest.length < part.length)) ||
        (open === "verbs" && startsWithVerb && (listing || sharesObject(last, part[0], rest))));
    if (last !== undefined && goesOn) {
      const link =
        open === "negation" ||
        LIST_WORD.test(last.at(-1) ?? "") ||
        (open === "verbs" && !startsWithVerb);
      last.push(...(link ? [] : ["or"]), ...rest);
    } else if (last !== undefined && open !== undefined && !part.some(isVerb)) {
      skipped = true; // "…, under any circumstances, …" and "…, the docs, …" say nothing about tests
      continue;
    } else clauses.push([...part]);
    listing = goesOn && startsWithVerb;
    open = unfinished(clauses.at(-1) ?? []);
    skipped = false;
  }
  return clauses;
}

const toWords = (text: string): string[] =>
  text
    .split(/\s+/u)
    .map((word) => word.replace(/^["'`@*[{<]+|["'`*\]}>]+$/gu, ""))
    .filter((word) => word.length > 0)
    .map((word) => (isTestPath(word) ? word : word.toLowerCase()));

/** "Do not: edit the tests" and "Do not:\n- edit the tests" put the negation in front of every item. */
const LISTED_BAN =
  /\b(do not|don't|never|must not|should not):((?:(?:[ \t]*\n)+[ \t]*(?:[-*]|\d+[.)])\s[^\n]*)+|[^\n]*)/giu;

export function readTestChangeRequest(request: string): TestChangeRequest {
  const readings: Reading[] = [];
  const sentences = request
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/\b(do)nt\b/giu, "$1n't")
    .replace(LISTED_BAN, (_match, ban: string, items: string) =>
      /^\s*\n/u.test(items)
        ? items.replace(/(\n\s*(?:[-*]|\d+[.)]))\s/gu, `$1 ${ban} `)
        : `${ban}${items}`,
    )
    .split(/[;!?()\u2014]+|[.:](?=\s|$)|\s-\s|\n\s*(?=[-*\n]|\d+\.)/u);
  for (const sentence of sentences) {
    const parts = sentence
      .split(",")
      .map(toWords)
      .filter((words) => words.length > 0);
    for (const words of sentenceClauses(parts)) {
      for (const [index, word] of words.entries()) {
        const reading = readVerb(words, word, index);
        if (reading !== undefined) readings.push(reading);
      }
      if (LEAVES_TESTS_ALONE.test(words.join(" ")))
        readings.push({ says: "forbids", kind: "test" });
    }
  }
  const bans = readings.filter(({ says }) => says === "forbids");
  // "update the cart tests, but don't touch the snapshots": some test changes were asked for. "move the helper out of
  // the tests folder, don't change the tests" asks for none.
  const asked = readings.some(
    (reading) =>
      reading.says === "changes" &&
      !bans.some(
        (ban) =>
          reading.around === "folder" || (reading.around === "tests" && ban.kind === reading.kind),
      ),
  );
  if (asked) return "asked";
  if (bans.length > 0) return "forbidden";
  return readings.length > 0 ? "asked" : "none";
}
