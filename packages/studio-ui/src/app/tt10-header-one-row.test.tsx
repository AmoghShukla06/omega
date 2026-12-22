// @vitest-environment jsdom
// The header on a phone (599 px and narrower) is one row that keeps the project's name, cut with an ellipsis and whole in
// its title; Deploy and Schedules go to the ☰ menu's Deployment group there. On every width the header's places (Projects,
// Runs, Review) and its Deploy and Schedules share one look.
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProjectsLinks } from "../projects/ProjectsLink.js";
import { SchedulesAction } from "../schedules/SchedulesAction.js";
import { DeployAction } from "./DeployAction.js";
import { Header } from "./Header.js";

const css = readFileSync(path.join(import.meta.dirname, "../theme/studio.css"), "utf8");
const phoneRules = () => [...css.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)].map((found) => found[1]!).join("\n");
/** The last declaration of `property` for exactly `selector` in the phone block (the one that wins). */
const lastPhone = (selector: string, property: string): string | undefined => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = [...phoneRules().matchAll(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))]
    .flatMap((rule) => [...rule[1]!.matchAll(new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+)`, "g"))].map((value) => value[1]!.trim()));
  return found.at(-1);
};
const classes = (html: string, testid: string): string[] => {
  const tag = new RegExp(`<[a-z]+ [^>]*data-testid="${testid}"[^>]*>`).exec(html)?.[0] ?? "";
  return (/class="([^"]*)"/.exec(tag)?.[1] ?? "").split(" ");
};

describe("the header on a phone is one row that keeps the project's name", () => {
  it("does not wrap, on Home or inside an agent", () => {
    expect(lastPhone(".header", "flex-wrap")).toBe("nowrap");
    expect(phoneRules()).not.toMatch(/\.header\[data-workspace="false"\]\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(phoneRules()).not.toMatch(/\.header\[data-workspace="false"\] \.header-side\s*\{[^}]*flex:\s*1 0 100%/);
    expect(lastPhone(".header-side", "flex-wrap")).toBe("nowrap");
  });

  it("keeps the project's crumb, cut with an ellipsis", () => {
    expect(phoneRules()).not.toMatch(/\.header\[data-workspace="false"\] \.crumbs\s*\{[^}]*display:\s*none/);
    expect(phoneRules()).not.toMatch(/\.crumb-project\[data-deeper="true"\][^{]*\{[^}]*display:\s*none/);
    expect(phoneRules()).toMatch(/\.crumbs \.crumb-project\s*\{[^}]*text-overflow:\s*ellipsis/);
    const html = renderToStaticMarkup(<Header project="support-desk-with-a-long-name" entry={{ id: "nested", label: "Nested" }} thread="alpha" waiting={0}
      live={false} theme="system" onTheme={() => undefined} />);
    expect(html).toMatch(/class="crumb-project"[^>]*title="support-desk-with-a-long-name"/);
  });

  it("moves Deploy and Schedules into the menu's Deployment group", () => {
    expect(phoneRules()).toMatch(/\.header \.header-deploy, \.header \.header-schedules, \.header \.header-act\s*\{\s*display:\s*none/);
    expect(phoneRules()).toMatch(/\.header \.header-places-deployment\s*\{[^}]*display:\s*flex/);
  });
});

describe("behind omega serve on a phone (480 px and narrower) the project's crumb shows the whole name", () => {
  it("sets no 45% cap on the project's crumb: it gives way first by its flex-shrink alone", () => {
    expect(css).not.toMatch(/\.crumbs \.crumb-project\s*\{[^}]*max-width:\s*45%/);
    expect(lastPhone(".crumbs .crumb-project", "flex")).toBe("0 100 auto");
  });
});

describe("the header's places and its Deploy and Schedules share one look", () => {
  it("draws Projects, Runs, Review, Deploy and Schedules with the one header-nav class, neither underlined links nor bordered buttons", () => {
    const html = renderToStaticMarkup(<span className="header"><ProjectsLinks /><DeployAction /><SchedulesAction /></span>);
    const schedules = /<button [^>]*class="([^"]*header-schedules[^"]*)"/.exec(html)?.[1]?.split(" ") ?? [];
    for (const list of [classes(html, "projects-link"), classes(html, "runs-open"), classes(html, "review-open"), classes(html, "header-deploy"), schedules]) {
      expect(list).toContain("header-nav");
      expect(list).not.toContain("button");
      expect(list).not.toContain("link-button");
    }
    expect(css).toMatch(/\.header \.header-nav\s*\{[^}]*text-decoration:\s*none[^}]*\}/);
    expect(css).toMatch(/\.header \.header-nav\s*\{[^}]*border:\s*0/);
  });
});
