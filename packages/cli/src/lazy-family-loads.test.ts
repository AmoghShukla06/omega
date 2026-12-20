// Start-up slice 2 (#12848) loads the bench family on dispatch: the `let { … } = {} as typeof import("<module>")` holders
// at the top of cli-main.ts are filled by loadBenchFamily. Dropping a name from loadBenchFamily's destructure still
// compiles and fails only when that command runs (independent lens #14872 P2-2), so these pin every holder to its fill.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(fileURLToPath(new URL("./cli-main.ts", import.meta.url)), "utf8");

/** Names between `{` and `}`, one per comma, comments and whitespace removed. */
function names(list: string): string[] {
  return list.split("\n").map((line) => line.split("//")[0]!).join(" ").split(",").map((name) => name.trim()).filter((name) => name !== "");
}

/** The body of `export async function loadBenchFamily` up to its closing brace at column 0. */
function loaderBody(): string {
  const start = SOURCE.indexOf("export async function loadBenchFamily(");
  expect(start).toBeGreaterThan(0);
  const end = SOURCE.indexOf("\n}\n", start);
  return SOURCE.slice(start, end);
}

describe("the bench family's lazy bindings", () => {
  it("every holder declared for a module loadBenchFamily imports is filled by it, name for name", () => {
    const body = loaderBody();
    // const [benchPackage, official, …] = await Promise.all([import("@omega/bench"), import("./bench-official-command.js"), …])
    const variables = names(/const \[([^\]]*)\] = await Promise\.all\(/u.exec(body)![1]!);
    const specifiers = [...body.matchAll(/import\("([^"]+)"\)/gu)].map((match) => match[1]!);
    expect(specifiers.length).toBeGreaterThanOrEqual(variables.length - 1); // the last entry is loadVerificationVerdictLine()
    const moduleOf = new Map(variables.map((variable, index) => [variable, specifiers[index]]));

    const filled = new Map<string, Set<string>>();
    for (const match of body.matchAll(/\(\{([^}]*)\} = (\w+)\);/gu)) {
      const specifier = moduleOf.get(match[2]!);
      expect(specifier, match[2]).toBeDefined();
      filled.set(specifier!, new Set([...(filled.get(specifier!) ?? []), ...names(match[1]!)]));
    }

    const declared = new Map<string, Set<string>>();
    for (const match of SOURCE.matchAll(/let \{([^}]*)\} = \{\} as typeof import\("([^"]+)"\)/gu)) {
      if (!filled.has(match[2]!)) continue; // families main() fills in their own dispatch branch
      declared.set(match[2]!, new Set([...(declared.get(match[2]!) ?? []), ...names(match[1]!)]));
    }

    expect([...filled.keys()].sort()).toEqual([...declared.keys()].sort());
    for (const [specifier, want] of declared) expect([...filled.get(specifier)!].sort(), specifier).toEqual([...want].sort());
  });

  it("loadBenchFamily loads every module it names", async () => {
    const { loadBenchFamily } = await import("./cli-main.js");
    await expect(loadBenchFamily()).resolves.toBeUndefined();
  }, 120_000);

  it("the channels branch fills a module-level holder, the shape the dispatch reader reads (lens #14872 P3-1)", () => {
    expect(SOURCE).toContain('let { channelsCommand } = {} as typeof import("./channels-command.js");');
    expect(SOURCE).not.toContain('(await import("./channels-command.js")).channelsCommand');
  });

  it("personal service answers its help and unknown commands before it loads @omega/studio (lens #14872 P3-2)", () => {
    const start = SOURCE.indexOf("async function personalService(args: string[]): Promise<number> {");
    const body = SOURCE.slice(start, SOURCE.indexOf("\n}\n", start));
    const help = body.indexOf("printPersonalServiceHelp();");
    const unknown = body.indexOf("personalServiceCommandUnavailable(command);");
    expect(help).toBeGreaterThan(0);
    expect(unknown).toBeGreaterThan(help);
    expect(body.indexOf("await loadStudioProcessCommand();")).toBeGreaterThan(unknown);
  });
});
