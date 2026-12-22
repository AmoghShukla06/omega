// @vitest-environment jsdom
// Inside an agent on a wide screen, the header's Deploy menu stands in for Home's Deploy and Schedules (which leave the row there):
// one "Deploy" control whose list holds the header's deployment controls, each opening the same panel as the header's own button,
// a refused one greyed with its reason on its own line. Keyboard: the button opens and closes the list, Escape closes it and gives
// focus back, a choice closes it. The stylesheet draws it only inside an agent and not on a phone (where the ☰ menu has the same
// items), so each control is reachable once at every width. Deterministic component interactions in jsdom with a stand-in
// connection, and the stylesheet's rules as written; e2e/header-deploy-menu.spec.ts measures it in Chromium.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCallerAbility } from "@omega/studio-protocol/client";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { CALLER_CONTROLS } from "../connection/caller-controls.js";
import { SchedulesAction } from "../schedules/SchedulesAction.js";
import { DeployAction } from "./DeployAction.js";
import { DeployMenu } from "./DeployMenu.js";

vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => context,
  useOptionalConnection: () => context,
}));
vi.mock("../schedules/SchedulesPanel.js", () => ({
  SchedulesPanel: () => (
    <div role="dialog" data-testid="schedules-panel">
      Schedules
    </div>
  ),
}));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
function connectionFor(may: readonly StudioCallerAbility[], server = "omega serve") {
  const api = {
    send: vi.fn(async () => idle),
    getDeploymentStop: vi.fn(async () => ({ stopped: null })),
    stopDeployment: vi.fn(async () => ({ stopped: null })),
    resumeDeployment: vi.fn(async () => ({ stopped: null })),
  };
  return {
    api,
    epoch: 1,
    gate: { kind: "ready" },
    info: {
      project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 },
      capabilities: ["deploy"],
      server: { name: server, version: "test" },
      caller: { kind: "user", name: "Vera", may },
    },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined,
  };
}
let context: {
  connection: ReturnType<typeof connectionFor>;
  gate: { kind: string };
  epoch: number;
};
const use = (may: readonly StudioCallerAbility[], server?: string) => {
  const connection = connectionFor(may, server);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  use([]);
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

/** The header inside an agent as App wires it: Deploy, the Deploy menu and Schedules in the status position. */
async function header({
  schedules = true,
}: {
  readonly schedules?: boolean;
} = {}): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <header className="header" data-testid="header" data-workspace="true">
        <div className="header-side">
          <DeployAction />
          <DeployMenu />
          {schedules && <SchedulesAction />}
        </div>
      </header>,
    ),
  );
  return host;
}
const q = <T extends Element = HTMLElement>(selector: string) => host!.querySelector<T>(selector);
const menuButton = () => q<HTMLButtonElement>('[data-testid="header-deploy-menu"]');
async function openMenu(): Promise<HTMLElement> {
  await act(async () => {
    menuButton()!.click();
  });
  const group = q('[data-testid="header-deploy-menu-deployment"]');
  expect(group, "the Deploy menu has a Deployment group").not.toBeNull();
  return group!;
}
const label = (item: Element) => item.textContent?.trim();

describe("the Deploy menu inside an agent", () => {
  it("is one labelled button (its name is Deploy, its list closed) that opens the list it controls", async () => {
    use(["deployment:deploy", "deployment:stop"]);
    await header();
    const button = menuButton();
    expect(button, "a Deploy menu in the header").not.toBeNull();
    expect(button!.tagName).toBe("BUTTON");
    expect(label(button!)).toBe("Deploy");
    expect(button!.getAttribute("aria-expanded")).toBe("false");
    expect(button!.getAttribute("aria-controls")).toBeNull();
    const group = await openMenu();
    expect(button!.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(button!.getAttribute("aria-controls")!)?.contains(group)).toBe(
      true,
    );
    const head = group.querySelector(".header-places-head");
    expect(head?.textContent).toBe("Deployment");
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-labelledby")).toBe(head!.id);
    expect([...group.querySelectorAll("button")].map(label)).toEqual([
      "Deploy",
      "Schedules",
      "Stop or resume the deployment",
    ]);
    // Its own ids: never the phone menu's (both can be in one page).
    expect(head!.id).not.toBe("header-deployment-head");
    expect(
      [...group.querySelectorAll("button")].every((item) =>
        item.dataset.testid?.startsWith("header-deploy-menu-"),
      ),
    ).toBe(true);
  });

  it("Deploy opens the Deploy sheet (the same as the header's button) and the choice closes the list", async () => {
    use(["deployment:deploy"], "omega dev");
    await header({ schedules: false });
    const group = await openMenu();
    expect([...group.querySelectorAll("button")].map(label)).toEqual(["Deploy"]);
    await act(async () => {
      group.querySelector<HTMLButtonElement>('[data-testid="header-deploy-menu-deploy"]')!.click();
    });
    expect(menuButton()!.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      await import("./DeployPanel.js");
    });
    await vi.waitFor(() =>
      expect(q('[role="dialog"]')?.textContent ?? "").toMatch(/^Deploy support-desk/),
    );
  });

  it("Schedules opens the Schedules panel", async () => {
    use(["deployment:deploy"]);
    await header();
    const group = await openMenu();
    await act(async () => {
      [...group.querySelectorAll("button")].find((item) => label(item) === "Schedules")!.click();
    });
    await vi.waitFor(() => expect(q('[data-testid="schedules-panel"]')).not.toBeNull());
  });

  it("for a viewer, refused items are greyed with the reason on their own line, and a click does nothing (the list stays open)", async () => {
    await header();
    const group = await openMenu();
    const deploy = q<HTMLButtonElement>('[data-testid="header-deploy-menu-deploy"]')!;
    expect(group.contains(deploy)).toBe(true);
    expect(deploy.getAttribute("aria-disabled")).toBe("true");
    expect(deploy.classList.contains("menu-refused")).toBe(true);
    const note = document.getElementById(deploy.getAttribute("aria-describedby") ?? "");
    expect(note?.textContent).toBe(CALLER_REFUSED_REASON["deployment:deploy"]);
    expect(label(deploy)).toBe("Deploy");
    const listened = vi.fn();
    window.addEventListener("studio:open-deploy", listened);
    await act(async () => {
      deploy.click();
    });
    window.removeEventListener("studio:open-deploy", listened);
    expect(listened).not.toHaveBeenCalled();
    expect(menuButton()!.getAttribute("aria-expanded")).toBe("true");
  });

  it("Escape closes the list and gives focus back to the menu button; a click outside closes it too", async () => {
    use(["deployment:deploy"]);
    await header();
    await openMenu();
    const item = q<HTMLButtonElement>('[data-testid="header-deploy-menu-deploy"]')!;
    item.focus();
    await act(async () => {
      item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(menuButton()!.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(menuButton());
    await openMenu();
    await act(async () => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(menuButton()!.getAttribute("aria-expanded")).toBe("false");
  });

  it("is not drawn when the header has no deployment control (the page cannot reach omega dev yet)", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(
        <header className="header" data-testid="header" data-workspace="true">
          <DeployMenu />
        </header>,
      ),
    );
    expect(menuButton()).toBeNull();
  });

  it("the caller table names its Deploy item with the header's Deploy", () => {
    const row = CALLER_CONTROLS.find((control) => control.action === "Deploy");
    expect(row?.controls).toContain("header-deploy-menu-deploy");
    expect(
      CALLER_CONTROLS.find((control) => control.action === "Stop or resume the deployment")
        ?.controls,
    ).toContain("header-deploy-menu-stop");
  });
});

describe("the stylesheet draws it only inside an agent from 900 px (each control reachable once at every width)", () => {
  const css = readFileSync(`${process.cwd()}/src/theme/studio.css`, "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const outside = css.replace(/@media[^{]*\{[\s\S]*?\n\}/g, "");
  const phone = [...css.matchAll(/@media \(max-width: 599px\) \{([\s\S]*?)\n\}/g)]
    .map((block) => block[1]!)
    .join("\n");
  const narrow = [
    ...css.matchAll(/@media \(min-width: 600px\) and \(max-width: 899px\) \{([\s\S]*?)\n\}/g),
  ]
    .map((block) => block[1]!)
    .join("\n");
  const rule = (text: string, selector: string) =>
    new RegExp(
      `(^|[},\\n])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`,
    ).exec(text)?.[2] ?? "";

  it("off on Home, on inside an agent, where Deploy and Schedules leave the row", () => {
    expect(rule(outside, ".header-deploy-menu")).toMatch(/display:\s*none/);
    expect(rule(outside, '.header[data-workspace="true"] .header-deploy-menu')).toMatch(
      /display:\s*inline-flex/,
    );
    expect(outside).toContain(
      '.header[data-workspace="true"] .header-deploy, .header[data-workspace="true"] .header-schedules { display: none; }',
    );
  });

  it("off on a phone, where the ☰ menu's Deployment items show", () => {
    expect(rule(phone, '.header[data-workspace="true"] .header-deploy-menu')).toMatch(
      /display:\s*none/,
    );
    expect(phone).toMatch(/\.header \.header-places-deployment \{[^}]*display: flex/);
  });

  it("off from 600 to 899 px, where the row has no room for it: the ☰ menu and its Deployment items stand in", () => {
    expect(narrow).not.toBe("");
    expect(rule(narrow, '.header[data-workspace="true"] .header-deploy-menu')).toMatch(
      /display:\s*none/,
    );
    expect(rule(narrow, ".header-places .header-menu")).toMatch(/display:\s*inline-flex/);
    expect(rule(narrow, ".header-places-list")).toMatch(/display:\s*none/);
    expect(narrow).toMatch(/\.header \.header-places-deployment \{[^}]*display: flex/);
    // Home's own Deploy and Schedules leave the row there too, so each is reachable once (in the ☰ list).
    expect(narrow).toContain(
      ".header .header-deploy, .header .header-schedules, .header .header-act { display: none; }",
    );
  });

  it("behind omega serve from 600 px, the caller chip gives way (never below its icon) so the row stays inside the window", () => {
    expect(css).toMatch(
      /@media \(min-width: 600px\) \{\s*\.header:has\(\.caller\) \.crumbs \{ flex-shrink: 1000; \}\s*\.header:has\(\.caller\) \.header-side \{ flex: 0 1 auto; min-width: 0; \}/,
    );
    expect(css).toContain(
      ".header:has(.caller) .header-side > .caller { flex: 0 1 auto; min-width: 44px; }",
    );
  });

  it("up to 1199 px on Home with a refused control (its reason beside it), the same ☰ menu holds them", () => {
    const serveHome = [
      ...css.matchAll(/@media \(min-width: 900px\) and \(max-width: 1199px\) \{([\s\S]*?)\n\}/g),
    ]
      .map((block) => block[1]!)
      .join("\n");
    expect(serveHome).toContain(
      '.header[data-workspace="false"]:has(.header-act) :is(.header-deploy, .header-schedules, .header-act) { display: none; }',
    );
    expect(serveHome).toMatch(
      /\.header\[data-workspace="false"\]:has\(\.header-act\) \.header-places-deployment \{[^}]*display: flex/,
    );
  });
});
