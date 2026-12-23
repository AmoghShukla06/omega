import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { modelsRegistryCommand, providersRegistryCommand } from "../models-registry-command.js";
import {
  openOverlayForEdit,
  parseOverlayText,
  resetModelRegistryCache,
  toOverlayYaml,
  validateModelRegistryOverlay,
  writeOverlay,
} from "./model-registry-overlay.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { editOverlayYaml } from "./overlay-yaml-edit.js";

const HAND_WRITTEN = `# Team models. Ask Dana before changing prices.
version: 1

providers:
    # the box under the desk
    lab:
        baseUrl: 'http://127.0.0.1:8000/v1'   # vLLM
        auth: { none: true }

models:
    # small and fast
    - id: tiny
      provider: lab
      contextWindow: 32000   # measured
      pricing: { input: 0.1, output: 0.2 }  # per 1M

    # the big one
    - id: "big:70b"
      provider: lab
      contextWindow: 131072
      # its notes

hide: [ 'openai/*-preview' ]   # noisy
# end of file
`;

let root: string;
let file: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-overlay-yaml-"));
  mkdirSync(path.join(root, ".omega"));
  file = path.join(root, ".omega", "models.yaml");
  resetModelRegistryCache();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  resetModelRegistryCache();
});

/** Runs `omega <command> --project` on `text` and returns the exit code, the output and the file after it. */
async function run(text: string, command: string) {
  writeFileSync(file, text);
  return { ...(await runIn(root, command)), after: readFileSync(file, "utf8") };
}
async function runIn(cwd: string, command: string, flags: readonly string[] = ["--project"]) {
  const written: string[] = [];
  const stream = { write: (value: string) => written.push(value) > 0 };
  const io = {
    env: { OMEGA_HOME: path.join(root, "home") },
    cwd,
    stdout: stream,
    stderr: stream,
    readStdin: async () => "example-key",
  };
  const [area, ...args] = [...command.split(" "), ...flags];
  const code = await (area === "models"
    ? modelsRegistryCommand(args, io)
    : providersRegistryCommand(args, io));
  return { code, output: written.join("") };
}
/** Every kind of change a command makes, one after the other. */
const CHANGES = [
  "providers add --openai-compatible http://127.0.0.1:9/v1 --id lab --keyless --header X-Team=agents",
  "providers add --openai-compatible http://127.0.0.1:8/v1 --id 01ab --auth-env LAB_KEY --label Lab#2",
  "models add tiny --provider lab --context 32k",
  "models add big:70b --provider lab --context 128k --max-output 8k --input-price 0.1 --output-price 0.4 --tools",
  "models edit tiny --provider lab --name Tiny --reasoning low,high --default-effort high --fast-variant tiny-fast",
  "models edit tiny --provider lab --hidden --compact-at 80 --compact-strategy tool-gist",
  "models edit big:70b --provider lab --price-unknown --vision",
  "models edit tiny --provider lab --visible --context 64k",
  "models edit gpt-5.5 --provider openai --input-price 1 --output-price 2",
  "models hide openai/gpt-3*",
  "models hide */*-preview",
  "models unhide openai/gpt-3*",
  "models compaction --auto-compact 85 --strategy keep-recent --keep-recent 6",
  "models compaction --forecast 60",
  "models import IMPORT --format openai --provider 01ab",
  "models remove tiny --provider lab",
  "models compaction --reset",
  "models unhide */*-preview",
  "providers remove lab",
  "providers remove 01ab",
  "models remove gpt-5.5 --provider openai",
  "models add new --provider openai --context 8k",
];

/** `text` with one line replaced, removed (undefined) or followed by more lines. */
const withLine = (text: string, line: string, ...next: string[]): string => {
  expect(text).toContain(`${line}\n`);
  return text.replace(`${line}\n`, next.map((each) => `${each}\n`).join(""));
};

describe("a models.yaml someone wrote by hand", () => {
  it.each([
    [
      "models edit tiny --provider lab --context 64k",
      withLine(
        HAND_WRITTEN,
        "      contextWindow: 32000   # measured",
        "      contextWindow: 64000   # measured",
      ),
    ],
    [
      "models edit tiny --provider lab --input-price 0.3",
      withLine(
        HAND_WRITTEN,
        "      pricing: { input: 0.1, output: 0.2 }  # per 1M",
        "      pricing: { input: 0.3, output: 0.2 }  # per 1M",
      ),
    ],
    [
      "models hide openai/gpt-3*",
      withLine(
        HAND_WRITTEN,
        "hide: [ 'openai/*-preview' ]   # noisy",
        "hide: [ 'openai/*-preview', \"openai/gpt-3*\" ]   # noisy",
      ),
    ],
    [
      "models unhide openai/*-preview",
      withLine(HAND_WRITTEN, "hide: [ 'openai/*-preview' ]   # noisy", "hide: []   # noisy"),
    ],
    [
      "models add new --provider lab --context 8k",
      withLine(
        HAND_WRITTEN,
        "      # its notes",
        "      # its notes",
        "    - id: new",
        "      provider: lab",
        "      contextWindow: 8000",
      ),
    ],
  ])("%s changes only its own value", async (command, expected) => {
    const { code, output, after } = await run(HAND_WRITTEN, command);
    expect(code, output).toBe(0);
    expect(after).toBe(expected);
  });

  it("removing a model takes its lines and its own comments, and leaves the rest", async () => {
    const { code, output, after } = await run(HAND_WRITTEN, "models remove big:70b --provider lab");
    expect(code, output).toBe(0);
    expect(after).toBe(HAND_WRITTEN.replace(/ {4}- id: "big:70b"[\s\S]*# its notes\n/, ""));
  });

  it.each([
    [
      "models add new --provider openai",
      "# mine\nversion: 1\nmodels: []   # none yet\nhide: []\n",
      "# mine\nversion: 1\nmodels:   # none yet\n  - id: new\n    provider: openai\nhide: []\n",
    ],
    [
      "models add new --provider openai",
      "version: 1\nmodels:\n  - id: a # first\n    provider: openai\n# noisy ones\nhide:\n  - x/*\n",
      "version: 1\nmodels:\n  - id: a # first\n    provider: openai\n  - id: new\n    provider: openai\n# noisy ones\nhide:\n  - x/*\n",
    ],
    [
      "models edit a --provider openai --context 8k",
      "version: 1\nmodels: [{ id: a, provider: openai, contextWindow: 4000 }] # one line\n",
      "version: 1\nmodels: [{ id: a, provider: openai, contextWindow: 8000 }] # one line\n",
    ],
    [
      "models hide y/*",
      "version: 1\nhide:\n  # noisy\n  - x/*\n  # - z/*\n# end",
      'version: 1\nhide:\n  # noisy\n  - x/*\n  # - z/*\n  - "y/*"\n# end',
    ],
    [
      "models unhide x/*",
      "version: 1\nhide:   # list\n  # noisy\n  - x/*\n# end\n",
      "version: 1\nhide: []   # list\n  # noisy\n# end\n",
    ],
    [
      "models compaction --auto-compact 80",
      "# only a comment\n",
      "# only a comment\nversion: 1\ncompaction:\n  autoCompactPercent: 80\n",
    ],
    [
      "models compaction --auto-compact 80",
      "version: 1\ncompaction:\n  fastModel: small:latest # cheap\n  autoCompactPercent: 70 # was 60\n",
      "version: 1\ncompaction:\n  fastModel: small:latest # cheap\n  autoCompactPercent: 80 # was 60\n",
    ],
    [
      "providers remove lab",
      "version: 1\nproviders:\n  lab: # old\n    baseUrl: http://127.0.0.1:1/v1\n    auth:\n      none: true\n  # the new one\n  01ab:\n    baseUrl: http://127.0.0.1:2/v1\n    auth:\n      none: true\n",
      "version: 1\nproviders:\n  # the new one\n  01ab:\n    baseUrl: http://127.0.0.1:2/v1\n    auth:\n      none: true\n",
    ],
  ])("%s in another layout", async (command, text, expected) => {
    const { code, output, after } = await run(text, command);
    expect(code, output).toBe(0);
    expect(after).toBe(expected);
  });

  it("adds a provider whose id starts with a digit so that it can be read back", async () => {
    const { code, output, after } = await run(
      "version: 1 # mine\n",
      "providers add --openai-compatible http://127.0.0.1:9/v1 --id 01ab --keyless",
    );
    expect(code, output).toBe(0);
    expect(after).toMatch(/^version: 1 # mine\nproviders:\n {2}01ab:\n/);
  });

  it.each([
    ["a file Omega wrote", (doc: unknown) => `# header\n${toOverlayYaml(doc)}`],
    [
      "a file with one inline list of models",
      () => "version: 1\nmodels: [{id: m1, provider: openai, contextWindow: 1000}]\nhide: []\n",
    ],
  ])("ends with the same values as models.json after every change: %s", async (_, yaml) => {
    const doc = { version: 1, models: [{ id: "m1", provider: "openai", contextWindow: 1000 }] };
    const json = path.join(root, "json");
    mkdirSync(path.join(json, ".omega"), { recursive: true });
    const twin = path.join(json, ".omega", "models.json");
    writeFileSync(twin, JSON.stringify(doc));
    const list = path.join(root, "list.json");
    writeFileSync(list, JSON.stringify({ data: [{ id: "a/b" }, { id: "c:1" }] }));
    let text = yaml(doc);
    const values = (from: string, format: "json" | "yaml") => {
      const parsed = parseOverlayText(from, format);
      const checked = parsed.ok ? validateModelRegistryOverlay(parsed.value) : parsed;
      if (!checked.ok) throw new Error(JSON.stringify(checked));
      // An emptied section keeps its key in the YAML file.
      return Object.fromEntries(
        Object.entries(checked.doc).filter(
          ([, value]) => typeof value !== "object" || Object.keys(value).length > 0,
        ),
      );
    };
    for (const change of CHANGES) {
      const command = change.replace("IMPORT", list);
      const { code, output, after } = await run(text, command);
      const other = await runIn(json, command);
      expect({ code, output: output.split("\n")[0] }, change).toMatchObject({ code: 0 });
      expect(other.code, `${change}: ${other.output}`).toBe(0);
      expect(values(after, "yaml"), change).toEqual(values(readFileSync(twin, "utf8"), "json"));
      expect(after.includes("# header")).toBe(text.includes("# header"));
      text = after;
    }
  });

  it("keeps Windows line endings", async () => {
    const windows = HAND_WRITTEN.replaceAll("\n", "\r\n");
    const { code, output, after } = await run(
      windows,
      "models add new --provider lab --context 8k",
    );
    expect(code, output).toBe(0);
    expect(after.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });

  it.each([
    ["a key twice", "    - id: tiny", "    - id: tiny\n      contextWindow: 1000"],
    [
      "the value to remove on the dash line",
      "    - id: tiny",
      "    - pricing: { input: 1 , output: 2 }\n      id: tiny",
    ],
  ])("changes nothing when it cannot edit in place: %s", async (_, line, instead) => {
    const text = HAND_WRITTEN.replace(line, instead).replace(
      "      pricing: { input: 0.1, output: 0.2 }  # per 1M\n",
      "",
    );
    const { code, output, after } = await run(
      text,
      "models edit tiny --provider lab --context 64k --price-unknown",
    );
    expect(after).toBe(text);
    expect(code).toBe(1);
    expect(output).toContain("nothing changed");
  });

  it("stores no key when the provider it is for cannot be saved", async () => {
    const command =
      "providers add --openai-compatible http://127.0.0.1:9/v1 --id lab --replace --key-stdin";
    const accounts = () =>
      new OmegaProviderStore({ env: { OMEGA_HOME: path.join(root, "home") } }).accountsFor("lab");
    const text = HAND_WRITTEN.replace(
      "    lab:\n",
      "    lab:\n        baseUrl: http://127.0.0.1:1/v1\n",
    );
    // A project's file takes no stored key, so this one is the user's own.
    const own = path.join(root, "home", "models.yaml");
    mkdirSync(path.dirname(own));
    const runOwn = async (before: string) => {
      writeFileSync(own, before);
      return { ...(await runIn(root, command, [])), after: readFileSync(own, "utf8") };
    };
    const refused = await runOwn(text);
    expect({ code: refused.code, after: refused.after }).toEqual({ code: 1, after: text });
    expect(await accounts()).toHaveLength(0);
    expect((await runOwn(HAND_WRITTEN)).code).toBe(0);
    expect(await accounts()).toHaveLength(1);
  });

  it("changes nothing when the file was edited while the command ran", () => {
    writeFileSync(file, HAND_WRITTEN);
    const opened = openOverlayForEdit("project", { projectRoot: root, env: {} });
    if (!opened.ok) throw new Error(opened.errors.join());
    opened.overlay.doc = { ...opened.overlay.doc, hide: [] };
    const theirs = HAND_WRITTEN.replace("32000", "16000");
    writeFileSync(file, theirs);
    expect(writeOverlay(opened.overlay)).toMatchObject({
      ok: false,
      errors: [expect.stringContaining("Run it again")],
    });
    expect(readFileSync(file, "utf8")).toBe(theirs);
  });
});

describe("a value that is tidied up before it is saved", () => {
  it.each([
    ["models add n --provider openai --reasoning high,low", "reasoning: [low, high]"],
    ["models edit tiny --provider lab --reasoning max,high,low", "reasoning: [low, high, max]"],
  ])("%s is saved", async (command, saved) => {
    const { code, output, after } = await run(HAND_WRITTEN, command);
    expect({ code, output }).toMatchObject({ code: 0 });
    expect(after).toContain(saved);
    expect(after).toContain("# measured");
  });

  it("a label with a space at its end is saved without it", () => {
    writeFileSync(file, HAND_WRITTEN);
    const opened = openOverlayForEdit("project", { projectRoot: root, env: {} });
    if (!opened.ok) throw new Error(opened.errors.join());
    const { doc } = opened.overlay;
    const lab = { ...doc.providers!.lab!, label: "The lab " };
    opened.overlay.doc = { ...doc, providers: { lab } };
    expect(writeOverlay(opened.overlay)).toMatchObject({ ok: true });
    expect(readFileSync(file, "utf8")).toMatch(/label: "The lab"\n/);
  });
});

describe("a models.yaml that starts with a byte order mark", () => {
  it.each([
    HAND_WRITTEN.slice(HAND_WRITTEN.indexOf("version")),
    "hide: [a]\n",
    "hide:\r\n  - a\r\n",
  ])("changes like any other file and keeps the mark", async (text) => {
    const command = "models hide openai/gpt-3*";
    const plain = await run(text, command);
    const marked = await run(`\uFEFF${text}`, command);
    expect(marked.output.split("\n")[0]).toBe(plain.output.split("\n")[0]);
    expect(marked).toMatchObject({ code: 0, after: `\uFEFF${plain.after}` });
  });
});

it("reads each item of a long one-line list once", () => {
  const models = Array.from({ length: 400 }, (_, i) => ({ id: `m${i}`, size: 1 }));
  const line = (items: typeof models) =>
    `models: [${items.map(({ id, size }) => `{ id: ${id}, size: ${size} }`).join(", ")}]\n`;
  const changed = models.map((model) => ({ ...model, size: 2 }));
  let reads = 0;
  const after = editOverlayYaml(
    line(models),
    { models },
    { models: changed },
    {
      block: toOverlayYaml,
      scalar: String,
      identity: JSON.stringify,
      read: (text) => {
        reads += 1;
        const parsed = parseOverlayText(`value: ${text}`, "yaml");
        return parsed.ok ? (parsed.value as { value: unknown }).value : undefined;
      },
    },
  );
  expect(after).toBe(line(changed));
  expect(reads).toBe(models.length);
});

describe("a value in a message", () => {
  const SECRET = "ExampleTypedValue";
  /** Runs a command whose arguments may hold spaces, and returns its output without the paths. */
  async function said(area: typeof modelsRegistryCommand, args: string[]) {
    let output = "";
    const stream = { write: (value: string) => (output += value).length > 0 };
    const env = { OMEGA_HOME: path.join(root, "home") };
    const code = await area([...args, "--project"], {
      env,
      cwd: root,
      stdout: stream,
      stderr: stream,
    });
    return { code, output: output.replaceAll(root, "") };
  }
  const add = ["add", "--openai-compatible", "http://127.0.0.1:9/v1", "--id", "q", "--keyless"];

  it.each([`se"${SECRET} #x`, `"${SECRET} #x`, `${SECRET}" #x`, `[${SECRET}" #`])(
    "names the field and the line, not the header value: %s",
    async (value) => {
      writeFileSync(file, HAND_WRITTEN);
      const { code, output } = await said(providersRegistryCommand, [
        ...add,
        "--header",
        `X-A=${value}`,
      ]);
      expect(output).not.toContain(SECRET);
      expect(code).toBe(1);
      expect(output).toMatch(/the change at line \d+ would not be read back as asked: /);
      expect(output).toContain("providers.q.headers.X-A would ");
      expect(readFileSync(file, "utf8")).toBe(HAND_WRITTEN);
    },
  );

  it("does not repeat a header given without a name", async () => {
    for (const header of [SECRET, `=${SECRET}`]) {
      const { code, output } = await said(providersRegistryCommand, [...add, "--header", header]);
      expect(code).toBe(2);
      expect(output).toContain("--header takes Name=Value");
      expect(output).not.toContain(SECRET);
    }
  });

  it.each([
    [`"${SECRET}`, "Unterminated quoted string"],
    [`[${SECRET}`, "Unterminated inline array"],
    [`{ a: "${SECRET}`, "Unterminated inline map"],
    [`{ ${SECRET} }`, 'Inline map entry is not "key: value"'],
    [`x\n      ${SECRET}`, 'Expected a "key: value" entry'],
  ])("says what is wrong in a broken file without its text: %s", async (value, what) => {
    writeFileSync(file, `version: 1\nproviders:\n  q:\n    headers:\n      X-A: ${value}\n`);
    for (const args of [["hide", "x"], ["validate"]]) {
      const { code, output } = await said(modelsRegistryCommand, args);
      expect(code).toBe(1);
      expect(output).not.toContain(SECRET);
      expect(output).toMatch(/not valid YAML \(line \d+\)/);
      expect(output).toContain(what);
    }
  });
});

describe("a change that is refused", () => {
  const model = (...lines: string[]) =>
    ["version: 1", "models:", "  - id: tiny", "    provider: openai", ...lines, ""].join("\n");
  const edit = "models edit tiny --provider openai";
  it.each([
    [
      "a line that belongs to nothing",
      model("    name: |", "      tiny"),
      "models hide x",
      "line 6 does not line up with the entries around it",
    ],
    [
      "a repeated section",
      "version: 1\nhide: [a]\nhide: [b]\n",
      "models hide x",
      "line 3 repeats a key of the lines above it",
    ],
    [
      "a repeated list item",
      "version: 1\nhide:\n  - a\n  - b\n  - a\n",
      "models hide x",
      "line 5 repeats an item of the list above it",
    ],
    [
      "a list in another order",
      model("    capabilities:", "      reasoning:", "        - low", "        - high"),
      `${edit} --reasoning low,medium,high`,
      "the list at line 7 would have to change its order",
    ],
    [
      "a list that becomes one value",
      model("    capabilities:", "      reasoning:", "        - low", "        - high"),
      `${edit} --reasoning on`,
      "the value at line 6 would change its kind",
    ],
    [
      "the first value of a list item",
      "models:\n  - pricing: { input: 1, output: 2 }\n    id: tiny\n    provider: openai\n",
      `${edit} --price-unknown`,
      "line 2 starts a list item with the value to remove",
    ],
    [
      "a number YAML would read as text",
      model(),
      `${edit} --input-price 0.0000001 --output-price 1`,
      "the change at line 5 would not be read back as asked: models[0].pricing.input: ",
    ],
    [
      "a name that would leave a quote open",
      model(),
      `${edit} --name a"b~#c`,
      "the change at line 5 would not be read back as asked: models[0].name would leave the file unreadable",
    ],
    [
      "a name that would be cut off",
      model(),
      `${edit} --name a"~#c`,
      "the change at line 5 would not be read back as asked: models[0].name would have another value",
    ],
  ])("says what is wrong and in which line: %s", async (_, text, command, why) => {
    const written: string[] = [];
    writeFileSync(file, text);
    const stream = { write: (value: string) => written.push(value) > 0 };
    const [, ...args] = command.split(" ").map((arg) => arg.replace("~", " "));
    const code = await modelsRegistryCommand([...args, "--project"], {
      env: { OMEGA_HOME: path.join(root, "home") },
      cwd: root,
      stdout: stream,
      stderr: stream,
    });
    expect(written.join("")).toContain(
      `Not saved, so nothing changed:\n  ${file} cannot be changed in place without losing text in it: ${why}`,
    );
    expect(code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(text);
  });
});
