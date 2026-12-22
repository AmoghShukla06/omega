import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { modelCatalogList } from "./model-catalog-list.js";
import { DEFAULT_MODELS } from "./connect/vendor-metadata.js";

function capture(): { io: { stdout: { write(c: string): void }; env: NodeJS.ProcessEnv }; text: () => string } {
  const chunks: string[] = [];
  const home = mkdtempSync(path.join(tmpdir(), "omega-catalog-list-"));
  writeFileSync(
    path.join(home, "models-dev.json"),
    JSON.stringify({
      fetchedAt: 1,
      api: {
        groq: { id: "groq", models: { "openai/gpt-oss-20b": { id: "openai/gpt-oss-20b" } } },
        openrouter: {
          id: "openrouter",
          models: {
            "openai/gpt-4o-mini": { id: "openai/gpt-4o-mini" },
            "nvidia/nemotron-3-ultra-550b-a55b:free": { id: "nvidia/nemotron-3-ultra-550b-a55b:free" }
          }
        }
      }
    })
  );
  return {
    io: { stdout: { write: (c) => void chunks.push(c) }, env: { OMEGA_HOME: home } as NodeJS.ProcessEnv },
    text: () => chunks.join("")
  };
}

describe("omega models with no models.dev snapshot (a fresh install)", () => {
  it("still lists Anthropic and every vendor's default model", async () => {
    const chunks: string[] = [];
    const home = mkdtempSync(path.join(tmpdir(), "omega-catalog-empty-"));
    await modelCatalogList([], { stdout: { write: (c) => void chunks.push(c) }, env: { OMEGA_HOME: home } as NodeJS.ProcessEnv });
    const out = chunks.join("");
    expect(out).toContain("(anthropic)");
    // The defaults `omega chat --backend <vendor>` runs, read from the vendor table so the test follows a default change.
    for (const vendor of ["anthropic", "google"] as const) expect(out).toContain(`\n  ${DEFAULT_MODELS[vendor]}\n`);
  });
});

describe("omega models — the catalog the unstuck copy promises", () => {
  // The whole point of this command: `UNKNOWN_MODEL_FIX` tells a stuck operator to run it. Before
  // this existed, `models` printed provider smoke/conformance help and no catalog at all.
  it("lists providers with their model ids", async () => {
    const { io, text } = capture();
    expect(await modelCatalogList([], io)).toBe(0);
    expect(text()).toContain("groq");
    expect(text()).toContain("openai/gpt-oss-20b");
  });

  it("marks a passthrough provider so nobody reads the listing as exhaustive", async () => {
    const { io, text } = capture();
    await modelCatalogList(["--provider", "openrouter"], io);
    expect(text()).toContain("advisory");
    expect(text()).toContain("nvidia/nemotron-3-ultra-550b-a55b:free");
  });

  it("--grep narrows to matching ids", async () => {
    const { io, text } = capture();
    await modelCatalogList(["--grep", "nemotron"], io);
    expect(text()).toContain("nemotron-3-ultra");
    expect(text()).not.toContain("openai/gpt-oss-20b");
  });

  it("an unknown provider is exit 2 (a usage error, lead ruling 309), not a silent empty list", async () => {
    const { io, text } = capture();
    expect(await modelCatalogList(["--provider", "no-such-vendor"], io)).toBe(2);
    // Near no provider id, so the name is not shown; every id the catalog has is listed (lead ruling 410 Q3).
    expect(text()).toMatch(/^No provider: the --provider name given \(not shown\)\. None of the known names is close\. Known: (?:[a-z0-9._-]+, )+[a-z0-9._-]+\.\n$/);
    expect(text()).toContain("Known: anthropic, openai, ");
    expect(text()).toMatch(/, (?:groq|openrouter)[,.]/);
    expect(text()).not.toContain("no-such-vendor");
  });

  it("--provider with no id after it, or another flag next, is exit 2 naming the known ids, and lists nothing", async () => {
    for (const args of [["--provider"], ["--provider", "--json"], ["--provider="], ["--provider", ""]]) {
      const { io, text } = capture();
      const stderr: string[] = [];
      expect(await modelCatalogList(args, { ...io, stderr: { write: (c) => void stderr.push(c) } }), args.join(" ")).toBe(2);
      expect(args.includes("--json") ? text() : stderr.join(""), args.join(" ")).toBe("");
      expect(args.includes("--json") ? stderr.join("") : text(), args.join(" ")).toMatch(/^omega models: --provider needs a provider id after it, such as openai, so nothing was listed\. Known: anthropic, openai, (?:[a-z0-9._-]+, )*[a-z0-9._-]+\.\n$/);
    }
  });

  it("--json emits the same set as a machine-readable payload", async () => {
    const { io, text } = capture();
    await modelCatalogList(["--json"], io);
    const parsed = JSON.parse(text()) as { source: string; providers: readonly { id: string }[] };
    expect(parsed.source).toBe("catalog");
    expect(parsed.providers.some((p) => p.id === "openrouter")).toBe(true);
  });

  it("says so plainly when there is NO cached snapshot, rather than implying a 3-model world", async () => {
    const chunks: string[] = [];
    const empty = mkdtempSync(path.join(tmpdir(), "omega-catalog-empty-"));
    await modelCatalogList([], {
      stdout: { write: (c) => void chunks.push(c) },
      env: { OMEGA_HOME: empty } as NodeJS.ProcessEnv
    });
    expect(chunks.join("")).toContain("No models.dev snapshot cached");
  });

  it("lists the bundled snapshot ids too, so every id --model accepts is findable", async () => {
    const { io, text } = capture();
    expect(await modelCatalogList(["--provider", "openai", "--grep", "gpt-4.1"], io)).toBe(0);
    expect(text()).toContain("gpt-4.1");
  });
});
