import { describe, expect, it } from "vitest";
import { ToolMarkupFilter, stripToolMarkup } from "./claude-code-tool-markup.js";

const CALL = '<invoke name="Read">\n<parameter name="file_path">/tmp/a.txt</parameter>\n</invoke>';
const FENCE = "```";

/** The same text one character at a time, the way a slow stream delivers it. */
function byCharacter(text: string): string {
  const filter = new ToolMarkupFilter();
  let shown = "";
  for (const char of text) shown += filter.push(char);
  return shown + filter.flush();
}

function expectUnchanged(answer: string): void {
  expect(stripToolMarkup(answer)).toBe(answer);
  expect(byCharacter(answer)).toBe(answer);
}

describe("claude-code tool markup: the answer's own text is kept", () => {
  it.each([
    [
      "a tag named in prose",
      'A tool call starts with <invoke name="Read"> and then lists parameters. Step 2 runs it. The important conclusion is FORTYTWO.',
    ],
    [
      "a tag in a code span",
      'A tool call starts with `<invoke name="Read">` and then lists parameters. FORTYTWO.',
    ],
    [
      "results named in a code span",
      "The reply goes in `<function_results>` and the model reads it. FORTYTWO.",
    ],
    [
      "results named in prose",
      "Put it in <function_results> and close with </function_results> at the end. FORTYTWO.",
    ],
    ["wrappers named in prose", "Calls sit between <function_calls> and </function_calls> tags."],
    [
      "an opening and a closing tag named in prose",
      'Between <invoke name="Read"> and </invoke> go the parameters.',
    ],
    ["a whole call in a code span", `Write \`${CALL.replace(/\n/gu, "")}\` to read a file.`],
    [
      "a whole call in a double-backtick span",
      `Write \`\`a \` ${CALL.replace(/\n/gu, "")}\`\` to read a file.`,
    ],
    [
      "a fenced example",
      `Example:\n\n${FENCE}xml\n<function_calls>\n${CALL}\n</function_calls>\n${FENCE}\n\nThat is all.`,
    ],
    ["a tilde-fenced example", `Example:\n~~~\n${CALL}\n~~~\nThat is all.`],
    [
      "a fence inside a list",
      `1. Example:\n   ${FENCE}\n   ${CALL}\n   ${FENCE}\n- ${FENCE}\n  ${CALL}\n  ${FENCE}\nDone.`,
    ],
    [
      "a longer fence that holds a shorter one",
      `${FENCE}${FENCE}\n${FENCE}\n${CALL}\n${FENCE}\n${CALL}\n${FENCE}${FENCE}\nDone.`,
    ],
    [
      "a call that never closes",
      'Checking.\n<invoke name="Read">\n<parameter name="file_path">/tmp/a.txt\nThe answer is FORTYTWO.',
    ],
    [
      "a wrapped call that never closes",
      '<function_calls>\n<invoke name="Read">\n<parameter name="file_path">/tmp/a</parameter>\nFORTYTWO.',
    ],
    ["results that never close", "Checking.\n<function_results>\nThe answer is FORTYTWO."],
  ])("%s", (_name, answer) => {
    expectUnchanged(answer);
  });

  it("gives back a block that is still open after 200,000 characters", () => {
    const answer = `<function_results>\n${"x".repeat(200_100)}\nFORTYTWO.`;
    const filter = new ToolMarkupFilter();
    let shown = "";
    for (let at = 0; at < answer.length; at += 1_000)
      shown += filter.push(answer.slice(at, at + 1_000));
    expect(shown).toBe(answer); // before the turn ends
    expect(stripToolMarkup(answer)).toBe(answer);
  });
});

describe("claude-code tool markup: real calls are still hidden", () => {
  const hidden = (answer: string): string => {
    const shown = stripToolMarkup(answer);
    expect(byCharacter(answer)).toBe(shown);
    expect(shown).not.toMatch(/<\/?(?:invoke|parameter|function_)/u);
    return shown;
  };

  it("hides a wrapped call and its made-up results, and says once that nothing ran", () => {
    const shown = hidden(
      `Let me look.\n<function_calls>\n${CALL}\n${CALL}\n</function_calls>\n<function_results>\nsecret made-up file\n</function_results>\nDone.`,
    );
    expect(shown).toContain(
      "The model asked to run `Read`, but the claude-code backend can't run tools",
    );
    expect(shown).toContain("Also asked to run `Read`; nothing ran.");
    expect(shown).not.toContain("made-up");
    expect(shown).toContain("Let me look.");
    expect(shown).toContain("Done.");
  });

  it.each([
    [
      "after a code span and a closed fence",
      `Use \`ls\`.\n${FENCE}sh\nls\n${FENCE}\n${CALL}\nDone.`,
    ],
    ["after a one-line span of three backticks", `${FENCE}ls${FENCE} lists files.\n${CALL}\nDone.`],
    ["after a stray backtick in an earlier paragraph", `Press the \` key.\n\n${CALL}\nDone.`],
    ["after an escaped backtick", `Press the \\\` key.\n${CALL}\nDone.`],
    ["with no parameters", 'Checking.\n<invoke name="List"></invoke>\nDone.'],
    [
      "with backticks in a parameter",
      `<invoke name="Write"><parameter name="text">${FENCE}\n\`</parameter></invoke>\n${CALL}\nDone.`,
    ],
    ["after a tag that was only named", `The <invoke name="Read"> tag.\n${CALL}\nDone.`],
  ])("a call %s", (_name, answer) => {
    const shown = answer.includes("tag.") ? stripToolMarkup(answer) : hidden(answer);
    expect(byCharacter(answer)).toBe(shown);
    expect(shown).toContain("nothing ran");
    expect(shown).not.toContain("<parameter");
    expect(shown).toContain("Done.");
  });

  it("shows the same text wherever a chunk ends", () => {
    const answer = `Use \`<invoke name="A">\`.\n${FENCE}\n${CALL}\n${FENCE}\n<function_calls>\n${CALL}\n</function_calls>\nEnd <invoke name="B"> here.`;
    const whole = stripToolMarkup(answer);
    for (let cut = 1; cut < answer.length; cut += 1) {
      const filter = new ToolMarkupFilter();
      expect(
        filter.push(answer.slice(0, cut)) + filter.push(answer.slice(cut)) + filter.flush(),
        `cut at ${cut}`,
      ).toBe(whole);
    }
  });

  it("does not hold prose back once a tag turns out to be text", () => {
    const filter = new ToolMarkupFilter();
    expect(filter.push('It starts with <invoke name="Read"> and then')).toBe(
      'It starts with <invoke name="Read"> and then',
    );
  });

  it.each([
    ["backticks", "`".repeat(200_000)],
    ["tildes", "~".repeat(200_000)],
    ["spaces after a wrapper tag", `<function_calls>${" ".repeat(150_000)}`],
    ["spaces inside a tag", `<invoke name = ${" ".repeat(150_000)}`],
    ["an unclosed parameter", `<invoke name="Write"><parameter name="text">${"x".repeat(150_000)}`],
    ["unclosed made-up results", `<function_results>\n${"x".repeat(150_000)}`],
  ])(
    "a long answer sent one character at a time is not reread on every character: %s",
    (_name, answer) => {
      const started = performance.now();
      expect(byCharacter(answer)).toBe(answer);
      expect(performance.now() - started).toBeLessThan(10_000);
    },
  );
});
