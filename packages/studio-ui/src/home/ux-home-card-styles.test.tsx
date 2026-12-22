// Home's agent card takes its whole look from home.css (STUDIO-10X §6.2): Open and the agent's name carry no inline
// style and keep no pointer or focus state of their own. Open is sized by the one rule that sizes a form card's Run; the
// name reads as a link only while a mouse hovers it (so a tap leaves nothing behind) or the keyboard focuses it; Show
// conversations sits at the slot's left edge, apart from Open at the card's bottom right. omega dev's quieter output is
// written down where people look: the docs and the CHANGELOG name NODE_DEBUG=omega-studio and the once-per-start notice,
// as the code does, and init's comment says what its short Sandbox line is. Node only: the card renders through the
// package's lifecycle host (as in ux-home-open.test.tsx), and every stylesheet and source is read as written.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { AgentCard, type AgentCardProps } from "./AgentCard.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.dirname(here);
const repo = path.resolve(here, "../../../..");
const readSource = (file: string) => readFileSync(path.join(src, file), "utf8");
const readRepo = (file: string) => readFileSync(path.join(repo, file), "utf8");

interface Rule {
  /** The @media condition the rule sits in; undefined at the top level. */
  readonly media: string | undefined;
  readonly selectors: readonly string[];
  readonly declarations: ReadonlyMap<string, string>;
}

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

/** A stylesheet's style rules, comments left out and @media looked into. */
function rulesOf(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: Rule[] = [];
  const walk = (body: string, media: string | undefined) => {
    let at = 0;
    for (;;) {
      const open = body.indexOf("{", at);
      if (open < 0) return;
      let depth = 1;
      let end = open + 1;
      while (depth > 0 && end < body.length) {
        if (body[end] === "{") depth += 1;
        else if (body[end] === "}") depth -= 1;
        end += 1;
      }
      const prelude = squeeze(body.slice(at, open));
      const inner = body.slice(open + 1, end - 1);
      if (prelude.startsWith("@media")) walk(inner, squeeze(prelude.slice("@media".length)));
      else if (!prelude.startsWith("@")) {
        const declarations = new Map<string, string>();
        for (const part of inner.split(";")) {
          const colon = part.indexOf(":");
          if (colon > 0) declarations.set(squeeze(part.slice(0, colon)), squeeze(part.slice(colon + 1)));
        }
        found.push({ media, selectors: prelude.split(",").map(squeeze), declarations });
      }
      at = end;
    }
  };
  walk(text, undefined);
  return found;
}

const home = rulesOf(readSource("home/home.css"));
/** Every home.css rule naming `selector` (as written), wherever it sits. */
const rulesFor = (selector: string): Rule[] => home.filter((rule) => rule.selectors.includes(selector));
/** What `selector` last declares for `property`, at the top level or in `media`. */
function declared(selector: string, property: string, media?: string): string | undefined {
  let value: string | undefined;
  for (const rule of rulesFor(selector)) if (rule.media === media && rule.declarations.has(property)) value = rule.declarations.get(property);
  return value;
}
/** The properties `selector` declares, sorted, at the top level or in `media`. */
const propertiesOf = (selector: string, media?: string): string[] =>
  rulesFor(selector).filter((rule) => rule.media === media).flatMap((rule) => [...rule.declarations.keys()]).sort();

type Node = ReactElement<Record<string, unknown>>;
function elements(node: ReactNode): Node[] {
  const found: Node[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Record<string, unknown>>(child)) return;
    found.push(child, ...elements(child.props.children as ReactNode));
  });
  return found;
}

// ActionHost expands function components, not forwardRef objects: render through the real forwardRef render function.
function RenderCard(props: AgentCardProps): ReactElement {
  return (AgentCard as unknown as { render(props: AgentCardProps, ref: null): ReactElement }).render(props, null);
}

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const cardProps = (overrides: Partial<AgentCardProps> = {}): AgentCardProps => ({
  entry: { id: "support", label: "Support", kind: "workflow", source: { module: "omega.workflow.json", export: null }, runnable: true,
    loadError: null } as unknown as AgentCardProps["entry"],
  shape: { kind: "text" }, purpose: undefined, examples: [], last: undefined, now: NOW, sending: false, onAsk: vi.fn(), onOpen: vi.fn(),
  ...overrides
});

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

/** The look the name takes as a link: colour and line only. */
const LINK_LOOK = [["color", "var(--primary-ink)"], ["text-decoration", "underline"], ["text-underline-offset", "3px"]] as const;

describe("Home's agent card takes its look from home.css", () => {
  it("Open and the agent name are styled by home.css rules, with no inline style and no pointer state", () => {
    // No card, in any state, carries an inline style.
    const states: Partial<AgentCardProps>[] = [
      {}, { shape: { kind: "text", chat: true } }, { shape: { kind: "structured", fields: ["order_id"] } }, { shape: { kind: "free" } },
      { live: false }, { sending: true },
      { purpose: "Answers order questions.", examples: ["Where is my parcel A-1001?"], last: { at: new Date(NOW - 180_000).toISOString(), status: "succeeded" } }
    ];
    for (const state of states) expect(renderToStaticMarkup(<AgentCard {...cardProps(state)} />)).not.toMatch(/\sstyle="/);

    const props = cardProps();
    const view = new ActionHost(() => <RenderCard {...props} />);
    host = view;
    const tree = elements(view.tree);
    expect(tree.filter((node) => node.props["style"] !== undefined)).toEqual([]);

    // Open: the quiet secondary button, in the footer row home.css lays out, and nothing else.
    const rows = tree.filter((node) => node.props["className"] === "agent-foot-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe("div");
    const open = controls(rows[0]!.props["children"] as ReactNode, "card-open");
    expect(open).toHaveLength(1);
    expect(open[0]!.props).toMatchObject({ className: "button", "data-variant": "secondary" });
    expect(controls(rows[0]!.props["children"] as ReactNode, "agent-foot")).toHaveLength(1);

    // The name: a plain button with its class, its click and its words; no mouse, pointer, focus or blur handler, so it
    // holds no state that could stay behind after a tap.
    const name = controls(view.tree, "entry-row");
    expect(name).toHaveLength(1);
    expect(name[0]!.type).toBe("button");
    expect(Object.keys(name[0]!.props).sort()).toEqual(["children", "className", "data-entry-id", "data-testid", "onClick", "title", "type"]);
    expect(name[0]!.props.className).toBe("agent-name");
    for (const control of [name[0]!, open[0]!]) {
      expect(Object.keys(control.props).filter((key) => /^on(Mouse|Pointer|Touch|Focus|Blur)/.test(key))).toEqual([]);
    }
    const card = readSource("home/AgentCard.tsx");
    expect(card).not.toMatch(/\bstyle=\{/);
    expect(card).not.toMatch(/CSSProperties|onMouse(Enter|Leave)|onPointer(Enter|Leave)/);
    // Clicking the name or Open still opens the workspace, and the name is the same button afterwards.
    name[0]!.props.onClick!();
    open[0]!.props.onClick!();
    expect(props.onOpen).toHaveBeenCalledTimes(2);
    view.render();
    expect(Object.keys(controls(view.tree, "entry-row")[0]!.props).sort()).toEqual(Object.keys(name[0]!.props).sort());

    // home.css: Open and a form card's Run are sized by one rule, so they always look alike.
    const ways = home.filter((rule) => rule.selectors.includes(".agent-foot-row .button") || rule.selectors.includes(".agent-input .button"));
    expect(ways).toHaveLength(1);
    expect(ways[0]!.media).toBeUndefined();
    expect(ways[0]!.selectors).toEqual(expect.arrayContaining([".agent-input .button", ".agent-foot-row .button"]));
    expect(Object.fromEntries(ways[0]!.declarations)).toEqual({ "margin-left": "auto", height: "28px", padding: "0 10px", flex: "none" });
    // Each takes the 13 px of its row; the footer lays out its words, then Open at the far end.
    expect(declared(".agent-input", "font-size")).toBe("13px");
    expect(declared(".agent-foot-row", "font-size")).toBe("13px");
    expect(declared(".agent-foot-row", "display")).toBe("flex");
    expect(declared(".agent-foot-row", "align-items")).toBe("center");

    // The name at rest is the card's heading; it reads as a link on a mouse hover (only where the pointer can hover, so
    // a tap leaves no link look behind) and on keyboard focus. Colour and line only, so nothing on the card moves.
    expect(declared(".agent-name", "color")).toBe("var(--text)");
    expect(declared(".agent-name", "text-decoration")).toBeUndefined();
    expect(rulesFor("button.agent-name:hover").map((rule) => rule.media)).toEqual(["(hover: hover)"]);
    for (const [property, value] of LINK_LOOK) {
      expect(declared("button.agent-name:hover", property, "(hover: hover)")).toBe(value);
      expect(declared("button.agent-name:focus-visible", property)).toBe(value);
    }
    const lookOnly = LINK_LOOK.map(([property]) => property).sort();
    expect(propertiesOf("button.agent-name:hover", "(hover: hover)")).toEqual(lookOnly);
    expect(propertiesOf("button.agent-name:focus-visible")).toEqual(lookOnly);
    // A name shown while omega dev is stopped is words only, never a link.
    expect(rulesFor("span.agent-name:hover")).toEqual([]);
  });

  it("Show conversations sits apart from Open, at the slot's left edge", () => {
    expect(declared(".agent-slot", "flex-direction")).toBe("column");
    expect(declared(".agent-slot > .button", "align-self")).toBe("flex-start");
    // The rule reaches Show conversations: a direct .button child of the slot, after the card and its send problem.
    const screen = readSource("home/HomeScreen.tsx");
    const slot = /<div key=\{entry\.id\} className="agent-slot">([\s\S]*?)<\/div>\s*\);/.exec(screen);
    expect(slot).not.toBeNull();
    const inside = slot![1]!;
    expect(inside).toMatch(/^\s*<AgentCard\b/);
    expect(inside).not.toMatch(/<div\b/);
    // Whatever else decides when it shows (only under an agent that has run), the button is the slot's last child.
    expect(inside).toMatch(/\{live && [^<{}]*?<button type="button" className="button" data-variant="secondary" data-testid="home-history"[\s\S]*?>Show chats<\/button>\}\s*$/);
    // Open is inside the card, so the slot rule never moves it.
    const html = renderToStaticMarkup(<AgentCard {...cardProps()} />);
    expect(html).toMatch(/^<article class="agent-card"/);
    expect(html).toContain('data-testid="card-open"');
  });
});

describe("omega dev's and omega init's quieter output is written down", () => {
  const page = readRepo("docs/public-docs/get-started/project-structure.md");
  const heading = "### What `omega dev` prints";

  it("the docs name NODE_DEBUG=omega-studio and the once-per-start notice", () => {
    expect(page.split(heading)).toHaveLength(2);
    const start = page.indexOf(heading);
    const end = page.indexOf("\n### ", start + heading.length);
    const section = page.slice(start, end < 0 ? undefined : end);
    expect(section).toContain("NODE_DEBUG=omega-studio");
    expect(section).toContain("once per start");
    expect(section).toContain("not after a save or crash restarts project code");
    expect(section).toContain("Studio works without a sandbox");
    // No fence and no file:line citation in the section's prose (the docs gates' rules for a page like this one).
    expect(section).not.toContain("```");
    expect(section).not.toMatch(/\.ts:\d/);

    // What the docs say is what the code does: the notice is printed by the first worker of a start, and the note
    // only through Node's debug log under the omega-studio section.
    expect(readRepo("packages/studio/src/worker/protected-entries.ts")).toMatch(/if \(lifecycle\.view\(\)\.generationId === FIRST_GENERATION\)/);
    expect(readRepo("packages/studio/src/worker/worker-runtime.ts"))
      .toMatch(/debuglog\("omega-studio"\)\("Studio: project-core masking covers only core copies resolved by project entries/);

    // The CHANGELOG records it, linked to that section (its id is GitHub's slug of the heading's text).
    const changelog = readRepo("CHANGELOG.md");
    const lines = changelog.split("\n").filter((line) => line.startsWith("- `omega dev` prints its notice"));
    expect(lines).toHaveLength(1);
    const slug = heading.replace(/^#+ /, "").replace(/`/g, "").trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
    expect(slug).toBe("what-omega-dev-prints");
    for (const said of ["once per start", "NODE_DEBUG=omega-studio", "short `Sandbox:` line", "README's Sandbox section", "`sandbox.line`",
      `(docs/public-docs/get-started/project-structure.md#${slug})`]) {
      expect(lines[0]).toContain(said);
    }
  });

  it("init's code comment describes the short Sandbox line truthfully", () => {
    const choice = readRepo("packages/cli/src/init-sandbox-host.ts");
    expect(choice).not.toContain("The one `Sandbox:` line of the human output");
    expect(choice).not.toContain("the one `Sandbox:` line it prints");
    expect(choice).toMatch(/\/\*\* The full `Sandbox:` line, without a newline \(`--json`'s `sandbox\.line`\)\. Where the host refuses a kept local sandbox, init prints a short one/);
    // The short line it means is the one init prints, and the full line is the README's.
    // init prints it from its wording module (initSandboxRefusedLines); init-command.ts passes the full line to the README.
    expect(readRepo("packages/cli/src/init-wording.ts")).toContain("Studio and omega run work.");
    const init = readRepo("packages/cli/src/init-command.ts");
    expect(init).toMatch(/sandboxNote: initRefusedSandboxLine\(sandboxChoice\)/);
    // And the docs say the same of init's line.
    expect(page).toContain("retain local mode. The `Sandbox:` line names the cause, the next line why Docker can't take over (or that you asked for local)");
    expect(page).toContain("Studio works without a sandbox; the agent's shell commands need one.");
  });
});
