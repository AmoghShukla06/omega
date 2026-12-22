// Calm rule 14 (STUDIO-10X §3, P14) counted as the spec counts it: one concern. Every visible interactive element
// (links, buttons, fields, summaries, role=button/tab/link/switch/checkbox, tabindex >= 0, contenteditable), then only the
// exclusions the spec names: graph nodes, story rows (step rows, a turn's input, the steps-group header, the decided
// row, Home's and the rail's rows), agent cards with their chips and ask box, example chips, and the column divider.
// The product's own `data-density="content"` mark is NOT trusted here: an element is excluded only when the spec says
// it is content. Hidden means not on screen: no box, display none, visibility hidden, opacity 0 on it or an ancestor
// (earlier turns' action rows, §6.4 item 7), inert, aria-hidden, or a screen-reader-only clip. A control inside another
// counted control is one control.

import type { Page } from "playwright";

export interface Density {
  readonly count: number;
  /** `testid:words` of each counted control, in document order. */
  readonly counted: readonly string[];
}

/** The resting budget (rule 14), and the budget while a turn runs. */
export const AT_REST_BUDGET = 14;
export const RUNNING_BUDGET = 10;

export function density(page: Page): Promise<Density> {
  return page.evaluate(() => {
    const hiddenByAncestor = (element: Element): boolean => {
      for (let node: Element | null = element; node !== null; node = node.parentElement) {
        const style = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        if (style.opacity === "0") return true;
        const clipped = style.clip !== "" && style.clip !== "auto" && /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(style.clip);
        if (clipped || (box.width <= 1 && box.height <= 1 && style.overflow !== "visible")) return true;
      }
      return false;
    };
    const visible = (element: Element): boolean => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0"
        && element.closest("[inert]") === null && element.closest('[aria-hidden="true"]') === null && !hiddenByAncestor(element);
    };
    const selector = "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=link], [role=switch], " +
      "[role=checkbox], [tabindex]:not([tabindex='-1']), [contenteditable=true]";
    const all = [...new Set(document.querySelectorAll(selector))].filter(visible)
      .filter((element, _, list) => !list.some((other) => other !== element && other.contains(element) && other.matches("button, a[href], [role=button]")));
    const content = [
      '[data-testid="studio-node"], .react-flow__node',
      '[data-testid="step-row"], [data-testid="step-end"], [data-testid="decided"], [data-testid="turn-input"], [data-testid="steps-toggle"], [data-testid="recent-row"], ' +
        '[data-testid="waiting-row"], [data-testid="home-waiting-row"], [data-testid="thread-row"]',
      '[data-testid="agent-card"], [data-testid="entry-row"], [data-testid="ask-box"]',
      '[data-testid="example-chip"]',
      '[data-testid="divider"], [role="separator"], .workspace-divider',
      // The header carries Projects, Runs and Review on every screen (owner requirement): navigation, not workspace controls;
      // on a phone they are one menu button, the same navigation.
      '[data-testid="projects-link"], [data-testid="runs-open"], [data-testid="review-open"], [data-testid="header-menu"], ' +
        // Inside an agent the header's Deploy menu is the way to Home's Deploy and Schedules, which leave the row there (owner
        // decision 2026-12-19: a Deploy menu inside an agent on a wide screen): the same chrome as the places beside it.
        '[data-testid="header-deploy-menu"], ' +
        // The theme choice stays directly in the header inside an agent (a workspace test forbids resting it): a global
        // preference of the page's chrome, not a control of the work, so it is named here instead of hidden.
        '[data-testid="theme-toggle"], ' +
        // The crumb naming the agent you are in is the header's navigation too, like Projects, Runs and Review.
        '[data-testid="header-entry"], ' +
        // The chat bar names the tracing project the next run goes to (owner requirement).
        '[data-testid="project-choice"]'
    ].join(", ");
    const name = (element: Element) => `${element.getAttribute("data-testid") ?? element.tagName.toLowerCase()}:` +
      (element.getAttribute("aria-label") ?? element.textContent ?? element.getAttribute("placeholder") ?? "").trim().replace(/\s+/g, " ").slice(0, 28);
    const counted = all.filter((element) => !element.matches(content) && element.closest(content) === null).map(name);
    return { count: counted.length, counted };
  });
}
