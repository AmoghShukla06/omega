/**
 * Tests for scripts/docs/generate-options-tables.mjs and scripts/docs/gates/options-coverage.mjs.
 *
 * Generator cases run against a fixture repository written to a temporary directory: a workspace
 * package `@omega/fx` (packages/fx, with `src/` read through the TypeScript compiler API), its seeds in
 * scripts/docs/options-types.json, and docs pages under docs/public-docs. Retry jitter regressions
 * also read the tracked manifest and pages; no test writes the real tree.
 *
 *   node --test scripts/docs/generate-options-tables.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { documentedDefault, fillRegions, findRegions, runGenerator, unionMembers } from "./generate-options-tables.mjs";
import { gate, runOptionsCoverage } from "./gates/options-coverage.mjs";

describe("retry jitter documentation", () => {
  test("lists jitter and random in the tracked ModelRetryOptions manifest", () => {
    const list = JSON.parse(readFileSync(new URL("./options-types.json", import.meta.url), "utf8"));
    assert.deepEqual(list.types.find((type) => type.id === "ModelRetryOptions")?.fields, [
      "maxRetries", "totalRetryBudgetMs", "baseDelayMs", "maxDelayMs", "jitter", "random", "maxRetryAfterMs",
      "isTransient", "isAdditionalReplaySafe", "resendStreamCutBeforeOutput", "resendStreamCutAfterOutput", "resendStreamCutRunBudget",
      "sleep", "onRetry",
      "onRetryResume",
      // Later ModelRetryOptions declarations in model-retry.ts add these, so the manifest names where each comes from.
      ...["resendGatewayErrorStatus", "resendGatewayErrorRunBudget",
      "resendInternalServerErrorStatus", "connectionBackoff"]
        .map((name) => ({ name, from: "ModelRetryOptions", in: "packages/core/src/model-retry.ts" }))
    ]);
    assert.equal(list.counts.fields, list.types.reduce((sum, type) => sum + type.fields.length, 0));
  });

  test("documents jitter and random in both the generated reference table and option prose", () => {
    const page = readFileSync(new URL("../../docs/public-docs/components/models-and-providers.md", import.meta.url), "utf8");
    const region = findRegions(page).regions.find((entry) => entry.ref === "ModelRetryOptions");
    assert.ok(region, "ModelRetryOptions has a generated table");
    const lines = page.split("\n");
    const rows = lines.slice(region.start + 1, region.end);
    assert.ok(rows.some((line) => line.startsWith('| `jitter` | `"none"` \\| `"full"` | No | `"full"` |')), "the jitter row lists both modes and the full default");
    assert.ok(rows.some((line) => line.startsWith('| `random` | `() => number` | No | — |') && line.includes("[0, 1)") && line.includes("Math.random")), "the random row describes the sample contract and default source");
    const prose = lines.slice(region.end + 1).join("\n").split("\n### ")[0];
    assert.match(prose, /\*\*`jitter`\*\*[^\n]*"full"[^\n]*Retry-After[^\n]*"none"/);
    assert.match(prose, /\*\*`random`\*\*[^\n]*Math\.random[^\n]*\[0, 1\)/);
  });

  test("explains optional full jitter without claiming all retry waits are deterministic", () => {
    // The jitter details live on the Retry options page; the how-to links to it.
    const guide = readFileSync(new URL("../../docs/public-docs/how-to/models/retry-failed-model-calls-options.md", import.meta.url), "utf8");
    const howTo = readFileSync(new URL("../../docs/public-docs/how-to/models/retry-failed-model-calls.md", import.meta.url), "utf8");
    assert.doesNotMatch(howTo, /The waits have no random jitter/);
    assert.match(guide, /Full jitter \(`jitter: "full"`\)[^\n]*default/);
    assert.match(guide, /`jitter: "none"`[^\n]*deterministic/);
    assert.match(guide, /`random`[^\n]*`Math\.random`[^\n]*\[0, 1\)/);
    assert.match(guide, /random\(\) \* exponentialCap/);
    assert.match(guide, /Retry-After[^\n]*floor[^\n]*after jitter/);
    assert.doesNotMatch(guide, /The waits have no random jitter/);
  });
});

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-options-tables-"));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    writeFileSync(path.join(root, relative), content);
  }
  return root;
}

const read = (root, relative) => readFileSync(path.join(root, relative), "utf8");
const lineOf = (text, needle) => text.split("\n").findIndex((line) => line.includes(needle)) + 1;

const PACKAGE = JSON.stringify({ name: "@omega/fx", type: "module", exports: { ".": "./dist/index.js", "./extra": "./dist/extra.js" } });

const INDEX_TS = `import type { Shared } from "./extra.js";

export type Mode = "fast" | "safe";
export type Level = Mode | "off";
export type Id = string;

export interface RetryPolicy {
  /**
   * Attempts after the first.
   * @default 3
   */
  readonly retries?: number;
  /** Whether retries run at all. */
  readonly enabled: boolean;
}

export interface BaseOptions {
  /** A stable id for the widget. */
  readonly id?: Id;
}

export interface WidgetOptions extends BaseOptions {
  /** How the widget runs. Defaults to \`"safe"\`. */
  readonly mode?: Level | boolean;
  /** Retry behaviour; see {@link RetryPolicy}. */
  readonly retry?: RetryPolicy;
  readonly undocumented?: number;
  /** Time limit in milliseconds. */
  readonly timeoutMs?: number;
  /** Width in pixels. Default \`100\` when the widget is visible. */
  readonly width?: number;
  /** Modes to try. */
  readonly tags?: readonly Mode[];
  /** Label. */
  readonly label?: string;
  /** Receives every event. */
  readonly onEvent?: (event: { kind: string; payload: Record<string, unknown>; at: number }) => Promise<void> | void;
  /** Shared settings. */
  readonly shared?: Shared;
}

export interface ScannedOptions {
  /** Found through the page scan. */
  readonly depth?: number;
}

export interface HiddenOptions {
  /** Never reached. */
  readonly secret?: string;
}

export type PickedOptions = Omit<WidgetOptions, "retry">;

export interface ToolDefinition {
  /** Two. */
  readonly two?: string;
}

export const DEFAULT_LABEL = "widget";

export function makeWidget(options: WidgetOptions = {}): string {
  const timeoutMs = options.timeoutMs ?? 5000;
  const label = options.label ?? DEFAULT_LABEL;
  const width = (options.width ?? 1) * 2;
  const undocumented = options.undocumented ?? 1;
  return \`\${timeoutMs}\${label}\${width}\${undocumented}\`;
}

export function rebuildWidget(options: WidgetOptions): number {
  const undocumented = options.undocumented ?? 2;
  return undocumented;
}

function internalWidget(options: WidgetOptions): number {
  const timeoutMs = options.timeoutMs ?? 9;
  return timeoutMs;
}

export function otherWidget({ id = "w" }: BaseOptions): string {
  return id + String(internalWidget({}));
}

export function scanned(options: ScannedOptions): number {
  return options.depth ?? 0;
}

export function unmentioned(options: HiddenOptions): string {
  return options.secret ?? "";
}
`;

const EXTRA_TS = `export interface SharedSettings {
  /** Region name. */
  readonly region?: string;
}

export type Shared = SharedSettings;

export interface ToolDefinition {
  /** One. */
  readonly one?: string;
}
`;

const SEEDS = {
  seeds: {
    symbols: [{ module: "@omega/fx", name: "makeWidget" }],
    types: [{ module: "@omega/fx", name: "PickedOptions" }],
    surfaces: [{ module: "@omega/fx", file: "packages/fx/src/surface.ts", constant: "PUBLIC_VALUES" }],
    symbolFiles: [{ module: "@omega/fx", file: "scripts/docs/not-written-yet.json" }],
    pageScan: [{ module: "@omega/fx" }]
  }
};

const WIDGETS_MD = `# Widgets

Call \`scanned\` for depth.

## Widget options

<!-- fields: WidgetOptions -->
stale body
<!-- /fields -->

The id, mode, retry, timeoutMs, width, tags, label, onEvent and shared options.

### Retry policy

<!-- fields: RetryPolicy -->
<!-- /fields -->

Set retries, or turn it off with enabled.

\`\`\`md
<!-- fields: NotARegion -->
\`\`\`
`;

const MORE_MD = `# More

## Shared settings

<!-- fields: SharedSettings -->
<!-- /fields -->

The region.
`;

function widgetRepo(extra = {}) {
  return fixture({
    "packages/fx/package.json": PACKAGE,
    "packages/fx/src/index.ts": INDEX_TS,
    "packages/fx/src/extra.ts": EXTRA_TS,
    "packages/fx/src/surface.ts": `export const PUBLIC_VALUES = ["otherWidget"] as const;\n`,
    "scripts/docs/options-types.json": `${JSON.stringify(SEEDS, null, 2)}\n`,
    "docs/public-docs/widgets.md": WIDGETS_MD,
    "docs/public-docs/sub/more.md": MORE_MD,
    ...extra
  });
}

describe("regions", () => {
  test("markers in a fence are text; nested, unclosed and stray markers are problems", () => {
    const text = ["<!-- fields: A -->", "<!-- fields: B -->", "<!-- /fields -->", "```", "<!-- fields: C -->", "```", "<!-- /fields -->", "<!-- fields: D -->"].join("\n");
    const { regions, problems } = findRegions(text);
    assert.deepEqual(regions.map((region) => [region.ref, region.start, region.end]), [["A", 0, 2]]);
    assert.deepEqual(problems.map((problem) => problem.line), [2, 7, 8]);
  });

  test("fillRegions rewrites only region bodies and is idempotent", () => {
    const text = "# T\n\n<!-- fields: A -->\nold\n<!-- /fields -->\n\nprose\n";
    const once = fillRegions(text, () => "| x |");
    assert.equal(once, "# T\n\n<!-- fields: A -->\n\n| x |\n\n<!-- /fields -->\n\nprose\n");
    assert.equal(fillRegions(once, () => "| x |"), once);
    assert.throws(() => fillRegions("<!-- fields: A -->\n", () => ""), /never closed/);
  });

  test("documented defaults: tags, then unconditional prose only", () => {
    assert.equal(documentedDefault({ text: "", tags: [{ name: "default", text: "`3`" }] }), "3");
    assert.equal(documentedDefault({ text: "How it runs. Defaults to `\"safe\"`.", tags: [] }), '"safe"');
    assert.equal(documentedDefault({ text: "Default `0` ⇒ no routing.", tags: [] }), "0");
    assert.equal(documentedDefault({ text: "Width. Default `100` when visible.", tags: [] }), undefined);
    assert.equal(documentedDefault({ text: "Default-absent (unchanged).", tags: [] }), undefined);
    assert.equal(documentedDefault({ text: "Options for the default `psql` bridge.", tags: [] }), undefined, "after an article, the bare form names a thing, not a value");
    assert.equal(documentedDefault({ text: "When omitted, the default `SpecificityPolicy` applies.", tags: [] }), undefined);
    assert.equal(documentedDefault({ text: "Time limit, default `30000` milliseconds.", tags: [] }), "30000", "a unit after the value is still a value");
    assert.equal(documentedDefault({ text: "Index prefix, default `omega_memory` — validated.", tags: [] }), "omega_memory");
    assert.equal(documentedDefault({ text: "The bridge; the default is `psql` here.", tags: [] }), "psql");
  });
});

describe("generator", () => {
  const root = widgetRepo();
  let first;

  test("the list follows seeds, surfaces, the page scan and option-named fields", async () => {
    first = await runGenerator({ root, includes: [] });
    assert.deepEqual(first.problems, []);
    const list = JSON.parse(read(root, "scripts/docs/options-types.json"));
    assert.deepEqual(list.seeds, SEEDS.seeds, "seeds are kept as written");
    const reached = Object.fromEntries(list.types.map((type) => [type.id, type.reachedFrom]));
    assert.deepEqual(reached, {
      BaseOptions: "otherWidget({…}) (PUBLIC_VALUES)",
      PickedOptions: "seed type",
      RetryPolicy: "WidgetOptions.retry",
      ScannedOptions: "scanned(options) (@omega/fx API used on a docs page)",
      SharedSettings: "PickedOptions.shared",
      WidgetOptions: "makeWidget(options)"
    });
    const widget = list.types.find((type) => type.id === "WidgetOptions");
    assert.equal(widget.module, "@omega/fx");
    assert.equal(widget.declaredIn, "packages/fx/src/index.ts");
    assert.deepEqual(widget.fields.at(-1), { name: "id", from: "BaseOptions", in: "packages/fx/src/index.ts" });
    assert.equal(list.types.find((type) => type.id === "SharedSettings").module, "@omega/fx/extra");
  });

  test("tables: expanded unions, defaults by rule, TSDoc summaries and links", () => {
    const page = read(root, "docs/public-docs/widgets.md");
    const rows = page.split("\n").filter((line) => line.startsWith("| `"));
    const row = (name) => rows.find((line) => line.startsWith(`| \`${name}\` |`));
    assert.ok(!page.includes("stale body"));
    assert.equal(row("mode"), '| `mode` | `"fast"` \\| `"safe"` \\| `"off"` \\| `boolean` | No | `"safe"` | How the widget runs. Defaults to `"safe"`. |');
    assert.equal(row("retry"), "| `retry` | [`RetryPolicy`](#retry-policy) | No | — | Retry behaviour; see `RetryPolicy`. |");
    assert.equal(row("undocumented"), "| `undocumented` | `number` | No | — | — |", "two public entry points disagree, so no default");
    assert.equal(row("timeoutMs"), "| `timeoutMs` | `number` | No | `5000` | Time limit in milliseconds. |", "the internal helper's 9 does not count");
    assert.equal(row("width"), "| `width` | `number` | No | — | Width in pixels. Default `100` when the widget is visible. |");
    assert.equal(row("tags"), '| `tags` | `("fast" \\| "safe")[]` | No | — | Modes to try. |');
    assert.equal(row("label"), '| `label` | `string` | No | `"widget"` | Label. |');
    assert.equal(row("onEvent"), "| `onEvent` | `(event) => …` | No | — | Receives every event. |", "a long type is summarised as code, never linked to source");
    assert.equal(row("shared"), "| `shared` | [`Shared`](sub/more.md#shared-settings) | No | — | Shared settings. |");
    assert.equal(row("id"), '| `id` | `string` | No | `"w"` | A stable id for the widget. |');
    assert.deepEqual(rows.slice(0, 10).map((line) => line.split("`")[1]), ["mode", "retry", "undocumented", "timeoutMs", "width", "tags", "label", "onEvent", "shared", "id"]);
    assert.equal(row("retries"), "| `retries` | `number` | No | `3` | Attempts after the first. |");
    assert.equal(row("enabled"), "| `enabled` | `boolean` | Yes | — | Whether retries run at all. |");
    assert.ok(page.includes("```md\n<!-- fields: NotARegion -->\n```"), "a marker in a fence is left alone");
  });

  test("a second run changes nothing, and --check reports a hand-edited table without writing", async () => {
    const again = await runGenerator({ root, includes: [] });
    assert.deepEqual(again.outputs.filter((output) => output.changed), []);
    const page = path.join(root, "docs/public-docs/widgets.md");
    const edited = read(root, "docs/public-docs/widgets.md").replace("Time limit in milliseconds.", "Hand edit.");
    writeFileSync(page, edited);
    const checked = await runGenerator({ root, includes: [], check: true });
    assert.deepEqual(checked.outputs.filter((output) => output.changed).map((output) => output.path.split("/").at(-1)), ["widgets.md"]);
    assert.equal(readFileSync(page, "utf8"), edited, "--check writes nothing");
  });

  test("--paths fills only the named pages and leaves the list alone", async () => {
    const other = path.join(root, "docs/public-docs/sub/more.md");
    writeFileSync(other, MORE_MD);
    const scoped = await runGenerator({ root, includes: [], paths: ["docs/public-docs/widgets.md"] });
    assert.deepEqual(scoped.outputs.map((output) => output.path.split("/").at(-1)), ["widgets.md"]);
    assert.equal(read(root, "docs/public-docs/sub/more.md"), MORE_MD);
  });

  test("--report lists fields with no TSDoc summary at their declaration", async () => {
    const reported = await runGenerator({ root, includes: [], report: true });
    assert.deepEqual(reported.gaps, [`packages/fx/src/index.ts:${lineOf(INDEX_TS, "readonly undocumented?")}  PickedOptions.undocumented`]);
    assert.match(reported.summary, /^6 listed types, \d+ distinct field declarations, 1 without a TSDoc summary; 3 fields regions$/);
  });

  test("a name two public types share needs a module; the qualified form resolves", async () => {
    const repo = widgetRepo({ "docs/public-docs/tools.md": "# Tools\n\n<!-- fields: ToolDefinition -->\n<!-- /fields -->\n\n<!-- fields: @omega/fx/extra#ToolDefinition -->\n<!-- /fields -->\n" });
    const result = await runGenerator({ root: repo, includes: [] });
    assert.deepEqual(result.problems, ["docs/public-docs/tools.md:3: ToolDefinition names 2 exported types; write <module>#ToolDefinition (@omega/fx, @omega/fx/extra)"]);
    assert.match(read(repo, "docs/public-docs/tools.md"), /\| `one` \| `string` \| No \| — \| One\. \|/);
  });

  test("a type with a region on the linking page links there, not to its first region elsewhere", async () => {
    const repo = widgetRepo({ "docs/public-docs/widgets.md": `${WIDGETS_MD}\n## Shared here\n\n<!-- fields: SharedSettings -->\n<!-- /fields -->\n` });
    const result = await runGenerator({ root: repo, includes: [] });
    assert.deepEqual(result.problems, []);
    const shared = read(repo, "docs/public-docs/widgets.md").split("\n").find((line) => line.startsWith("| `shared` |"));
    assert.equal(shared, "| `shared` | [`Shared`](#shared-here) | No | — | Shared settings. |");
  });

  test("a seed that names nothing is a problem, not a silent gap", async () => {
    const repo = widgetRepo({ "scripts/docs/options-types.json": JSON.stringify({ seeds: { types: [{ module: "@omega/fx", name: "Missing" }] } }) });
    const result = await runGenerator({ root: repo, includes: [] });
    assert.deepEqual(result.problems, ["seed type @omega/fx#Missing is not an exported interface or type alias"]);
  });
});

const REACH_TS = `export const PHYSICAL: unique symbol = Symbol.for("fx.physical");

export interface StoreOptions {
  /** Where the store lives. */
  readonly url?: string;
}

export interface StoreFilter {
  /** Only these ids. */
  readonly ids?: readonly string[];
}

export interface HiddenOptions {
  /** Only a private method takes it. */
  readonly secret?: string;
}

export class Store {
  private constructor(private readonly url: string) {}
  static async open(options: StoreOptions = {}): Promise<Store> {
    return new Store(options.url ?? "");
  }
  list(filter?: StoreFilter): string[] {
    return filter?.ids ? [...filter.ids] : [this.url, this.secret({})];
  }
  private secret(options: HiddenOptions): string {
    return options.secret ?? "";
  }
}

export interface RecallInput {
  /** The question. */
  readonly q: string;
}

export interface Gate {
  recall(input: RecallInput): string;
}

export interface GateOptions {
  /** The gate's id. */
  readonly id?: string;
}

export function makeGate(options: GateOptions): Gate {
  return { recall: (input) => \`\${options.id ?? ""}\${input.q}\` };
}

export interface Part {
  /** The text. */
  readonly text: string;
}

export interface Unreached {
  /** Nothing hands this out. */
  readonly x?: number;
}

export interface Provider {
  /** Its id. */
  readonly id: string;
  /** Called for each part. */
  readonly onPart?: (part: Part) => void;
  /** Keyed by a symbol. */
  readonly [PHYSICAL]?: string;
}

export interface RouteOptions {
  /** The model. */
  readonly model: string;
}

export type ComboOptions = RouteOptions & (
  | {
      /** A key. */
      readonly key: string;
      readonly token?: string;
    }
  | {
      readonly key?: string;
      /** A token. */
      readonly token: string;
    }
);

export function combo(options: ComboOptions, provider: Provider): string {
  return options.model + provider.id;
}

export type Role = "system" | "user" | "assistant" | "tool";

export interface RoleOptions {
  /** The role. */
  readonly role?: Extract<Role, "system" | "user">;
}

export function withRole(options: RoleOptions): string {
  return options.role ?? "";
}

export interface ImportedOptions {
  /** A count. */
  readonly n?: number;
}

export function importedOnly(options: ImportedOptions): number {
  return options.n ?? 0;
}

export interface NamedOnlyOptions {
  /** Named on a page, never imported. */
  readonly m?: number;
}

export function recall(options: NamedOnlyOptions): number {
  return options.m ?? 0;
}
`;

const REACH_SEEDS = {
  seeds: {
    symbols: [
      { module: "@omega/fx", name: "Store" },
      { module: "@omega/fx", name: "makeGate" },
      { module: "@omega/fx", name: "combo", why: "a seed may say why it is one" },
      { module: "@omega/fx", name: "withRole" }
    ],
    pageScan: [{ module: "@omega/fx", match: "imports", includeRoots: ["examples/docs/"] }]
  }
};

const REACH_MD = `# API

The page names \`recall\` in code, but no example imports it.

<!-- include: examples/docs/use.ts#L3-L3 -->
\`\`\`ts
importedOnly({ n: 1 });
\`\`\`

## Provider

<!-- fields: Provider -->
<!-- /fields -->

The id, onPart and PHYSICAL.

## Part

<!-- fields: Part -->
<!-- /fields -->

The text.

## Unreached

<!-- fields: Unreached -->
<!-- /fields -->

The x.

## Combo

<!-- fields: ComboOptions -->
<!-- /fields -->

The model, key and token.

## Role

<!-- fields: RoleOptions -->
<!-- /fields -->

The role.
`;

function reachRepo() {
  return fixture({
    "packages/fx/package.json": JSON.stringify({ name: "@omega/fx", type: "module", exports: { ".": "./dist/index.js" } }),
    "packages/fx/src/index.ts": REACH_TS,
    "scripts/docs/options-types.json": `${JSON.stringify(REACH_SEEDS, null, 2)}\n`,
    "examples/docs/use.ts": 'import { importedOnly } from "@omega/fx";\n\nimportedOnly({ n: 1 });\n',
    "docs/public-docs/api.md": REACH_MD
  });
}

describe("reachability and rendering", () => {
  const root = reachRepo();
  let list;
  let page;

  test("classes, returned objects, imports, fields regions and intersection aliases are reached; private and unreached types are not", async () => {
    const result = await runGenerator({ root, includes: [] });
    assert.deepEqual(result.problems, []);
    list = JSON.parse(read(root, "scripts/docs/options-types.json"));
    page = read(root, "docs/public-docs/api.md");
    assert.equal(list.seeds.symbols[2].why, "a seed may say why it is one", "seeds are kept as written, `why` included");
    const reached = Object.fromEntries(list.types.map((type) => [type.id, type.reachedFrom]));
    assert.deepEqual(reached, {
      ComboOptions: "combo(options)",
      GateOptions: "makeGate(options)",
      ImportedOptions: "importedOnly(options) (@omega/fx API imported by a docs example)",
      Part: "Provider.onPart(part) (documented by a fields region)",
      Provider: "combo(provider) (documented by a fields region)",
      RecallInput: "makeGate().recall(input)",
      RoleOptions: "withRole(options)",
      StoreFilter: "new Store().list(filter)",
      StoreOptions: "Store.open(options)"
    });
    assert.ok(!("HiddenOptions" in reached), "a private method is not public API");
    assert.ok(!("NamedOnlyOptions" in reached), "an import scan does not count a name a page merely writes in code");
    assert.ok(!("Unreached" in reached), "a region type no public API reaches stays out");
  });

  test("a symbol-keyed member reads [SYMBOL], the same on every run, in the table and the list", async () => {
    assert.deepEqual(list.types.find((type) => type.id === "Provider").fields, ["id", "onPart", "[PHYSICAL]"]);
    assert.match(page, /\| `\[PHYSICAL\]` \| `string` \| No \| — \| Keyed by a symbol\. \|/);
    assert.doesNotMatch(page, /__@/);
    const again = await runGenerator({ root, includes: [], check: true });
    assert.deepEqual(again.outputs.filter((output) => output.changed), [], "--check is clean right after a run");
  });

  test("an intersection alias keeps every field and its comments; Extract<> expands to its literals", () => {
    const rows = page.split("\n").filter((line) => line.startsWith("| `"));
    assert.ok(rows.includes("| `model` | `string` | Yes | — | The model. |"));
    assert.ok(rows.includes("| `key` | `string` | No | — | A key. |"), rows.join("\n"));
    assert.ok(rows.includes("| `token` | `string` | No | — | A token. |"), rows.join("\n"));
    assert.ok(rows.includes('| `role` | `"system"` \\| `"user"` | No | — | The role. |'), rows.join("\n"));
    assert.ok(rows.includes("| `onPart` | `(part: Part) => void` | No | — | Called for each part. |"), rows.join("\n"));
  });

  test("the gate: prose that names the symbol explains [SYMBOL]; an unreached region type is unlisted", async () => {
    const found = (await runOptionsCoverage({ root, includes: [] })).filter((violation) => violation.severity === "error");
    assert.deepEqual(found.map((violation) => `${violation.code} ${violation.key}`), ["options-unlisted Unreached"]);
    assert.match(found[0].message, /without --paths/);
  });
});

const FUNCTION_TYPES_TS = `export interface PolicyInput {
  /** The tool names. */
  readonly tools: readonly string[];
}

export type ToolPolicy = (input: PolicyInput) => readonly string[];

export type BuildSpec = (name: string) => string;

export type HandlerSpec = ((name: string) => string) & {
  /** Its id. */
  readonly id: string;
};

export interface ExecutorOptions {
  /** Filters the tools. */
  readonly toolPolicy?: ToolPolicy;
  /** Builds the spec. */
  readonly buildSpec?: BuildSpec;
  /** A callable with a field. */
  readonly handler?: HandlerSpec;
}

export function makeExecutor(options: ExecutorOptions): string {
  return options.handler?.id ?? "";
}
`;

describe("function types", () => {
  test("a function type with no fields is never listed, whatever its name; a callable type with fields is", async () => {
    const root = fixture({
      "packages/fx/package.json": JSON.stringify({ name: "@omega/fx", type: "module", exports: { ".": "./dist/index.js" } }),
      "packages/fx/src/index.ts": FUNCTION_TYPES_TS,
      "scripts/docs/options-types.json": `${JSON.stringify({ seeds: { symbols: [{ module: "@omega/fx", name: "makeExecutor" }], types: [{ module: "@omega/fx", name: "BuildSpec" }] } }, null, 2)}\n`,
      "docs/public-docs/executor.md": "# Executor\n\n## Options\n\n<!-- fields: ExecutorOptions -->\n<!-- /fields -->\n\nThe toolPolicy, buildSpec and handler.\n\n## Policy input\n\n<!-- fields: PolicyInput -->\n<!-- /fields -->\n\nThe tools.\n"
    });
    const result = await runGenerator({ root, includes: [] });
    assert.deepEqual(result.problems, ["seed type @omega/fx#BuildSpec is a function type with no fields; document it in prose, not with a fields table"]);
    const list = JSON.parse(read(root, "scripts/docs/options-types.json"));
    assert.deepEqual(Object.fromEntries(list.types.map((type) => [type.id, type.reachedFrom])), {
      ExecutorOptions: "makeExecutor(options)",
      HandlerSpec: "ExecutorOptions.handler",
      PolicyInput: "ToolPolicy(input) (documented by a fields region)"
    }, "BuildSpec and ToolPolicy end in Spec and Policy but are callbacks; PolicyInput is still reached through ToolPolicy's parameter");
    const rows = read(root, "docs/public-docs/executor.md").split("\n").filter((line) => line.startsWith("| `"));
    assert.ok(rows.includes("| `toolPolicy` | `ToolPolicy` | No | — | Filters the tools. |"), rows.join("\n"));
    const found = (await runOptionsCoverage({ root, includes: [] })).map((violation) => `${violation.code} ${violation.key}`);
    assert.deepEqual(found, ["options-no-table HandlerSpec"], "no options-no-table for a function type");
  });
});

describe("nested unions", () => {
  test("an alias of a union inside a union reads as its members once, and a code span keeps its own |", async () => {
    assert.deepEqual(unionMembers('`string` | [`Part[]`](a.md#part) | `("a" | "b")[]`'), ["`string`", "[`Part[]`](a.md#part)", '`("a" | "b")[]`']);
    const root = fixture({
      "packages/fx/package.json": JSON.stringify({ name: "@omega/fx", type: "module", exports: { ".": "./dist/index.js" } }),
      "packages/fx/src/index.ts": "export type Json = string | number | Json[];\n\nexport interface MessageOptions {\n  /** The content. */\n  readonly content: string | Json | boolean;\n}\n\nexport function send(options: MessageOptions): string {\n  return String(options.content);\n}\n",
      "scripts/docs/options-types.json": JSON.stringify({ seeds: { symbols: [{ module: "@omega/fx", name: "send" }] } }),
      "docs/public-docs/send.md": "# Send\n\n<!-- fields: MessageOptions -->\n<!-- /fields -->\n\nThe content.\n"
    });
    const result = await runGenerator({ root, includes: [] });
    assert.deepEqual(result.problems, []);
    const row = read(root, "docs/public-docs/send.md").split("\n").find((line) => line.startsWith("| `content` |"));
    assert.equal(row, "| `content` | `string` \\| `number` \\| `Json[]` \\| `boolean` | Yes | — | The content. |");
  });
});

// The own-field reads of P-POLL B2 (each package keeps its own copy of these helpers, internal to it).
const OWN_FIELDS_TS = `export function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}
`;

const DECLARED_FIELD_TS = `export function declaredField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}
`;

const OWN_FIELD_DEFAULTS_TS = `import { declaredField } from "./declared-field.js";
import { ownField } from "./own-fields.js";

export interface RefInput {
  /** Protocol tag. */
  readonly protocol?: "x";
  /** Kind. */
  readonly kind?: string;
  /** Mode. */
  readonly mode?: string;
  /** Limit. */
  readonly limit?: number;
  /** Level. */
  readonly level?: number;
  /** Label. */
  readonly label?: string;
  /** Region. */
  readonly region?: string;
  /** Tier. */
  readonly tier?: string;
}

const DEFAULT_LIMIT = 10;
const FALLBACK: RefInput = {};

export function makeRef(options: RefInput): string {
  const ref = {
    protocol: ownField(options, 'protocol') ?? 'x',
    kind: options.kind ?? "k",
    level: options.level ?? 1
  };
  const mode = declaredField(options, "mode") ?? "fast";
  const limit = ownField(options, "limit") ?? DEFAULT_LIMIT;
  const tag = ownField(options, "label") ?? "unnamed";
  const region = ownField(FALLBACK, "region") ?? "us";
  const tier = ownField(options, "tier") ?? String(limit);
  return [ref.protocol, ref.kind, ref.level, mode, limit, tag, region, tier].join();
}

export function rebuildRef(options: RefInput): string {
  const kind = ownField(options, "kind") ?? "k";
  const level = ownField(options, "level") ?? 2;
  return kind + String(level);
}
`;

describe("own-field reads", () => {
  test("ownField(param, 'key') ?? x and declaredField(param, 'key') ?? x default the field as param.key ?? x does", async () => {
    const root = fixture({
      "packages/fx/package.json": JSON.stringify({ name: "@omega/fx", type: "module", exports: { ".": "./dist/index.js" } }),
      "packages/fx/src/index.ts": OWN_FIELD_DEFAULTS_TS,
      "packages/fx/src/own-fields.ts": OWN_FIELDS_TS,
      "packages/fx/src/declared-field.ts": DECLARED_FIELD_TS,
      "scripts/docs/options-types.json": JSON.stringify({ seeds: { symbols: [{ module: "@omega/fx", name: "makeRef" }] } }),
      "docs/public-docs/ref.md": "# Ref\n\n<!-- fields: RefInput -->\n<!-- /fields -->\n\nThe protocol, kind, mode, limit, level, label, region and tier.\n"
    });
    const result = await runGenerator({ root, includes: [] });
    assert.deepEqual(result.problems, []);
    const rows = read(root, "docs/public-docs/ref.md").split("\n").filter((line) => line.startsWith("| `"));
    const row = (name) => rows.find((line) => line.startsWith(`| \`${name}\` |`));
    assert.equal(row("protocol"), '| `protocol` | `"x"` | No | `"x"` | Protocol tag. |', "ownField(options, 'protocol') ?? 'x' in a property assignment");
    assert.equal(row("kind"), '| `kind` | `string` | No | `"k"` | Kind. |', "the old form (control), and an ownField site that agrees with it");
    assert.equal(row("mode"), '| `mode` | `string` | No | `"fast"` | Mode. |', "declaredField(options, \"mode\") ?? \"fast\" in a variable declaration");
    assert.equal(row("limit"), "| `limit` | `number` | No | `10` | Limit. |", "a const bound to a literal reads as the literal");
    assert.equal(row("level"), "| `level` | `number` | No | — | Level. |", "the old form's 1 and an ownField site's 2 disagree, so no default");
    assert.equal(row("label"), "| `label` | `string` | No | — | Label. |", "the binding names another field (tag), as with const tag = options.label ?? x");
    assert.equal(row("region"), "| `region` | `string` | No | — | Region. |", "read off a value that is not the parameter");
    assert.equal(row("tier"), "| `tier` | `string` | No | — | Tier. |", "a non-literal default");
  });
});

describe("options-coverage gate", () => {
  test("exports the gate contract gates/_runner.mjs discovers", () => {
    assert.equal(gate.name, "options-coverage");
    assert.equal(typeof gate.check, "function");
    assert.equal(typeof gate.description, "string");
  });

  test("a tree with no list is skipped with a note, not failed (the generator's --check guards the real list)", async () => {
    const root = fixture({ "docs/public-docs/index.md": "# Home\n" });
    const reported = [];
    const notes = [];
    await gate.check({ root, release: true, full: true, pages: [], allPages: [], note: (text) => notes.push(text) }, (...args) => reported.push(args));
    assert.deepEqual(reported, []);
    assert.deepEqual(notes, ["scripts/docs/options-types.json does not exist: options-coverage skipped"]);
  });

  test("known positives: no table, unexplained field, TSDoc gap, unlisted type, malformed region", async () => {
    const root = widgetRepo({
      "docs/public-docs/extra.md": "# Extra\n\n<!-- fields: HiddenOptions -->\n<!-- /fields -->\n\nThe secret.\n\n<!-- fields: RetryPolicy -->\n",
      "docs/public-docs/stub.md": "# Stub\n<!-- page: type=how-to status=stub -->\n\n<!-- fields: SharedSettings -->\n<!-- /fields -->\n"
    });
    const generated = await runGenerator({ root, includes: [] });
    assert.deepEqual(generated.problems, ["docs/public-docs/extra.md:8: <!-- fields: RetryPolicy --> is never closed with <!-- /fields -->"]);
    const found = (await runOptionsCoverage({ root, includes: [] })).map((violation) => `${violation.file}:${violation.line} ${violation.severity} ${violation.code} ${violation.key}`);
    const widgets = read(root, "docs/public-docs/widgets.md");
    assert.deepEqual(found, [
      "docs/public-docs/extra.md:3 error options-unlisted HiddenOptions",
      "docs/public-docs/extra.md:8 error options-region <!-- fields: RetryPolicy --> is never closed with <!-- /fields -->",
      `docs/public-docs/stub.md:${lineOf(read(root, "docs/public-docs/stub.md"), "| `region`")} warning options-field-unexplained SharedSettings.region`,
      `docs/public-docs/widgets.md:${lineOf(widgets, "| `undocumented`")} error options-field-unexplained WidgetOptions.undocumented`,
      `packages/fx/src/index.ts:${lineOf(INDEX_TS, "readonly undocumented?")} warning options-tsdoc-gap WidgetOptions.undocumented`,
      `scripts/docs/options-types.json:${lineOf(read(root, "scripts/docs/options-types.json"), '"id": "BaseOptions"')} warning options-no-table BaseOptions`,
      `scripts/docs/options-types.json:${lineOf(read(root, "scripts/docs/options-types.json"), '"id": "PickedOptions"')} warning options-no-table PickedOptions`,
      `scripts/docs/options-types.json:${lineOf(read(root, "scripts/docs/options-types.json"), '"id": "ScannedOptions"')} warning options-no-table ScannedOptions`
    ]);
    const released = await runOptionsCoverage({ root, includes: [], release: true });
    assert.ok(released.every((violation) => violation.severity === "error"), "--release fails on every warning");
    const scoped = await runOptionsCoverage({ root, includes: [], paths: ["docs/public-docs/widgets.md"] });
    assert.deepEqual(scoped.map((violation) => violation.code), ["options-field-unexplained", "options-tsdoc-gap"], "--paths skips other pages and the list-wide check");
  });

  test("a clean repository passes", async () => {
    const root = fixture({
      "packages/fx/package.json": PACKAGE,
      "packages/fx/src/index.ts": "export interface CleanOptions {\n  /** The name. */\n  readonly name: string;\n  /** How many. @default 1 */\n  readonly count?: number;\n}\nexport function clean(options: CleanOptions): string {\n  return options.name;\n}\n",
      "packages/fx/src/extra.ts": "export {};\n",
      "scripts/docs/options-types.json": JSON.stringify({ seeds: { symbols: [{ module: "@omega/fx", name: "clean" }] } }),
      "docs/public-docs/clean.md": "# Clean\n\n## Options\n\n<!-- fields: CleanOptions -->\n<!-- /fields -->\n\nSet `name`; `count` defaults to 1.\n"
    });
    const generated = await runGenerator({ root, includes: [] });
    assert.deepEqual(generated.problems, []);
    assert.match(read(root, "docs/public-docs/clean.md"), /\| `count` \| `number` \| No \| `1` \| How many\. \|/);
    assert.deepEqual(await runOptionsCoverage({ root, includes: [], release: true }), []);
  });
});
