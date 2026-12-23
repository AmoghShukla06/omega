import { describe, expect, it, vi } from "vitest";

import { firstElementContent, replaceElements, replaceSpans, replaceTags } from "./linear-text.js";
import {
  allowlistBuiltinHazard,
  allowlistLineHazard,
  allowlistValueHazard,
} from "./sandbox-allowlist-guard.js";
import {
  classifyHardenedCommandRisk,
  hasPipedCodeReadingInterpreter,
} from "./sandbox-command-risk.js";
import { replaceInnermostExtglobs, spellsDeploymentChange } from "./shell-pattern-readers.js";
import { createDuckDuckGoSearchPort } from "./web-search-providers.js";
import { createHttpWebFetchPort, htmlToText } from "./web-research.js";
import { classifyOmegaCommandRisk } from "./worker-command-approval.js";

// The tests compare how the time grows; the limit only leaves room for a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const page = (html: string) => async (): Promise<Response> =>
  new Response(html, { status: 200, headers: { "content-type": "text/html" } });

const LENGTH = 24_000;

/**
 * How the time grows from a text to one four times as long. In step with the text it is 4 times; with the square of the
 * text, 16. The best of a few runs is taken, and a run that another process disturbed is made again.
 */
async function growsWithTheText(
  read: (text: string) => unknown,
  unit: string,
  length = LENGTH,
): Promise<void> {
  const text = unit.repeat(Math.ceil(length / unit.length));
  const longer = unit.repeat(Math.ceil((length * 4) / unit.length));
  const best = async (input: string): Promise<number> => {
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const start = performance.now();
      await read(input);
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };
  let seen = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const short = await best(text);
    const long = await best(longer);
    if (long <= Math.max(8 * short, 25)) return;
    seen += ` ${short.toFixed(1)} -> ${long.toFixed(1)} ms;`;
  }
  expect.fail(`the time grew faster than the text:${seen}`);
}

describe("reading a very long page", () => {
  it.each(["<script>", "<svg ", "<!--", "<", "</p", "\r", "&#"])(
    "htmlToText keeps pace with a long page, case %#",
    async (unit) => {
      await growsWithTheText(htmlToText, unit);
    },
  );

  it.each(["<title>", "<h1 "])(
    "a long fetched page gets its title at the same pace, case %#",
    async (unit) => {
      const read = (html: string): Promise<unknown> =>
        createHttpWebFetchPort({ fetchImpl: page(html) }).fetchPage("https://pages.example/");
      await growsWithTheText(read, unit);
    },
  );

  it.each([
    '<a class="result__a" ',
    '<a class="result__a" href="x"',
    '<a class="result__a" href="x">',
    'class="result__snippet">',
    "<a ",
  ])("a search reads a long results page at the same pace, case %#", async (unit) => {
    const search = (html: string): Promise<unknown> =>
      createDuckDuckGoSearchPort({
        fetchImpl: async (url) =>
          String(url).includes("html") ? page(html)() : new Response("{}", { status: 200 }),
      }).search("q");
    const first = '<a class="result__a" href="https://one.example/">One</a>';
    const read = (text: string): Promise<unknown> => search(first + text);
    await growsWithTheText(read, unit, 1_500);
    await growsWithTheText(read, unit);
  });
});

describe("what a page reads as", () => {
  it("drops an element with its content, whatever its letter case, up to the first closing tag of its name", () => {
    expect(
      replaceElements(
        "a<SCRIPT x='1'>one</style></script>b<style>two</style >c</STYLE>d",
        ["script", "style"],
        "|",
      ),
    ).toBe("a|b|d");
    expect(replaceElements("a<script>one", ["script"], "|")).toBe("a<script>one");
    expect(replaceElements("<scripted>x</script>", ["script"], "|")).toBe("<scripted>x</script>");
    expect(replaceElements("<svg><style>x</style>", ["svg", "style"], "|")).toBe("<svg>|");
  });

  it("replaces a span from its opening to the first closing after it", () => {
    expect(replaceSpans("a<!-- b --> c --> d<!-->e", "<!--", "-->", "|")).toBe("a| c --> d<!-->e");
    expect(replaceTags("a<>b<c>d<e", "|")).toBe("a|b|d<e");
    expect(replaceTags("a<>b<c>d<e", "|", true)).toBe("a<>b|d<e");
    expect(replaceTags("<><b>", "|", true)).toBe("<>|");
  });

  it("takes an element's content from its first opening tag", () => {
    expect(firstElementContent("<TITLE lang='en'>One</title><title>Two</title>", "title")).toBe(
      "One",
    );
    expect(firstElementContent("<title></title>", "title")).toBe("");
    expect(firstElementContent("<title>One", "title")).toBeUndefined();
  });

  it("reads each result of a results page with its address, title and snippet", async () => {
    const html = [
      '<a rel="nofollow" class="result__a" href="https://one.example/?a=1">First <b>result</b></a>',
      '<a class="result__snippet" href="https://one.example/">About the <b>first</b></a>',
      '<a href="https://skipped.example/" class="result__a">address before class</a>',
      '<a class="large result__a" data-x="1" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ftwo.example%2F&amp;rut=1">Second</a>',
      '<a class="result__snippet">About the second</a>',
    ].join("\n");
    const port = createDuckDuckGoSearchPort({
      fetchImpl: async (url) =>
        String(url).includes("html") ? page(html)() : new Response("{}", { status: 200 }),
    });
    expect(await port.search("q")).toEqual([
      { title: "First result", url: "https://one.example/?a=1", snippet: "About the first" },
      { title: "Second", url: "https://two.example/", snippet: "About the second" },
    ]);
  });
});

describe("reading a very long command", () => {
  it.each(["${", '@("', "@('", "omega -omega ", "omega --env-file "])(
    "its risk is graded at the pace of its length, case %#",
    async (unit) => {
      await growsWithTheText(classifyOmegaCommandRisk, unit, 12_000);
    },
  );

  it.each(['@("', "@(\\", "@('", `!)!('"\\'"\\`])(
    "its groups are found at the same pace, case %#",
    async (unit) => {
      await growsWithTheText(replaceInnermostExtglobs, unit, 200_000);
    },
  );

  it.each(["omega -omega ", "omega --env-file "])(
    "a deployment is looked for at the same pace, case %#",
    async (unit) => {
      await growsWithTheText(spellsDeploymentChange, unit);
    },
  );

  it.each(["python3 ", "=git@"])(
    "the hardened checks read it at the same pace, case %#",
    async (unit) => {
      await growsWithTheText(
        (command) => classifyHardenedCommandRisk({ command: `git clone ${command}` }),
        unit,
        12_000,
      );
    },
  );

  it.each([
    "${",
    "a[",
    "a[$",
    "a",
    "[[",
    "test ",
    "((",
    " [",
    "${a[",
    "-BASH_FUNC_",
    "${BASH_FUNC_",
    "export ",
    "-LANG=",
  ])("the allowlist checks read it at the same pace, case %#", async (unit) => {
    await growsWithTheText(
      (text) => [
        allowlistLineHazard(text),
        allowlistValueHazard(text),
        allowlistBuiltinHazard(["read", text]),
      ],
      unit,
    );
  });
});

describe("reading a very long command to its end", () => {
  it.each(["1", "-", "a", "a[", " "])(
    "the allowlist checks read a subscript at the same pace, case %#",
    async (unit) => {
      await growsWithTheText((text) => allowlistLineHazard(`echo ${text}]`), unit);
    },
  );
  it.each(["env ", "nice ", `env "A='" `, "env -u '|' "])(
    "programs that start one another are read at the same pace, case %#",
    async (unit) => {
      const read = (text: string): boolean => hasPipedCodeReadingInterpreter(`${text}echo 'a|b'`);
      await growsWithTheText(read, unit, 6_000);
    },
  );
});
describe("what a command reads as", () => {
  it.each([
    ["env nice echo 'a | python3'", true],
    ["env nice echo 'a | python3 f.py'", false],
    ["env nice echo 'a || python3'", false],
    [`env "A='" nice echo ' | sh '`, true],
    [`env nice "A='" echo ' | sh'`, false],
    [`nice echo "' | sh"`, false],
    [`env -u '|' sh`, true],
    ["env sh -c 'nice nice cat | node'", true],
    ["$(env env echo '| sh')", true],
    ["env ls", false],
  ])("%j pipes into an interpreter: %j", (command, expected) => {
    expect(hasPipedCodeReadingInterpreter(command)).toBe(expected);
  });
  it.each([
    ["ls @(a|b)", "ls *"],
    ["ls @(a|!(b))", "ls @(a|*)"],
    ["ls ?(')') +(\")\") *(\\))", "ls * * *"],
    ["ls @(a", "ls @(a"],
    ['ls @("a)', 'ls @("a)'],
    ['ls @("a) @(b)"c)', "ls *"],
    ["ls @(\\\n)", "ls @(\\\n)"],
  ])("the groups of %j", (line, expected) => {
    expect(replaceInnermostExtglobs(line)).toBe(expected);
  });

  it.each([
    ["omega deploy prod", true],
    ["omega deploy status", false],
    ["omega --verbose --env-file .env deploy", true],
    ["omega --env-file deploy", true],
    ["npx @future-agi/omega@latest deploy", true],
    ["node dist/index.js --x deploy target add", true],
    ["node dist/index.js deploy target list", false],
    ["omega run deploy", false],
    ["omega --env-file omega deploy", true],
  ])("whether %j spells a deployment change", (line, expected) => {
    expect(spellsDeploymentChange(line)).toBe(expected);
  });

  it.each([
    "PATH=/x ls",
    "export -n PATH",
    "printf -v HOME x",
    "BASH_FUNC_a%%=x",
    "export BASH_FUNC_a",
    "echo ${x@P}",
    "echo ${a[$b]}",
    "a[`x`]",
    "[[ a -eq b ]]",
    "test -v x",
    "[ a -o -R x ]",
    "((x))",
    "echo $((1+x))",
    "echo ${a[b]}",
    "a[b]=1",
    "echo ${x:y}",
    "echo ${a[1]:y}",
    "echo ${PATH:=/x}",
    "echo ${HOME[0]=/x}",
    "LC_ALL=./x ls",
    "echo ${BASH_FUNC_a:=x}",
    "echo ${BASH_FUNC_a[b c]:=x}",
  ])("an allowlist refuses %j", (line) => {
    expect(allowlistLineHazard(line)).toBeDefined();
  });

  it.each([
    "echo hello",
    "echo ${x}",
    "echo ${x:-y}",
    "echo ${x:1:2}",
    "echo ${a[1]}",
    "LANG=C ls",
    "echo ${BASH_FUNC_a}",
    "ls -v x",
    "echo $((1+2))",
    "x=1 y=2 ls",
    "for f in a b; do ls $f; done",
  ])("an allowlist finds nothing in %j", (line) => {
    expect(allowlistLineHazard(line)).toBeUndefined();
  });
});
