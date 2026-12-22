// Page objects for browser tests of the society screen: where its parts are and what its DOM says. They read the
// page; nothing here changes it.

import type { Page } from "playwright";

export const SOCIETY_SELECTORS = {
  view: '[data-testid="entry-view"][data-entry-kind="society"]',
  canvas: '[data-testid="society-canvas"]',
  lane: '[data-testid="society-lane"]',
  memberTable: '[data-testid="society-member-table"]',
  memberRow: '[data-testid="society-member-row"]',
  needsYou: '[data-testid="society-needs-you"]',
  member: '[data-testid="society-member"]',
  memberId: (id: string) => `[data-testid="society-member-row"][data-member-id="${id}"]`,
  node: '[data-testid="society-node"]',
  edge: '[data-testid="society-edge"]',
  scrubber: '[data-testid="society-scrubber"]',
  range: '[data-testid="society-range"]',
  meta: '[data-testid="society-meta"]',
  replay: '[data-testid="society-replay"]',
  panel: '[data-testid="society-panel"]',
  tab: (tab: string) => `[data-testid="society-tabs"] [data-tab="${tab}"]`,
  message: '[data-testid="society-message"]',
  bid: '[data-testid="society-bid"]'
} as const;

/** One member card as the DOM shows it. */
export interface SocietyMemberOnPage {
  readonly memberId: string;
  /** The lane it sits in: its role, or "" when no roster names it. */
  readonly role: string;
  readonly holding: string;
  readonly given: number;
  readonly completed: number;
  readonly bids: number;
  readonly messages: number;
}

/** One sub-society chip as the DOM shows it. */
export interface SocietyNodeOnPage {
  readonly nodeId: string;
  readonly parentId: string;
  readonly status: string;
  readonly verified: string;
  readonly members: string;
}

export interface SocietyOnPage {
  readonly lanes: string[];
  readonly members: SocietyMemberOnPage[];
  readonly nodes: SocietyNodeOnPage[];
}

/** Every lane, member card and node chip, in DOM order. */
export function societyOnPage(page: Page): Promise<SocietyOnPage> {
  return page.evaluate(() => ({
    lanes: [...document.querySelectorAll<HTMLElement>('[data-testid="society-lane"]')].map((lane) => lane.dataset.role ?? ""),
    members: [...document.querySelectorAll<HTMLElement>('[data-testid="society-member-row"]')].map((card) => ({
      memberId: card.dataset.memberId!, role: card.dataset.role ?? card.querySelector("td:nth-child(2)")?.textContent ?? "",
      holding: card.dataset.holding ?? "", given: Number(card.dataset.given ?? 0), completed: Number(card.dataset.completed ?? 0),
      bids: Number(card.dataset.bids ?? 0), messages: Number(card.dataset.messages ?? 0)
    })),
    nodes: [...document.querySelectorAll<HTMLElement>('[data-testid="society-node"]')].map((chip) => ({
      nodeId: chip.dataset.nodeId!, parentId: chip.dataset.parentId ?? "", status: chip.dataset.status ?? "",
      verified: chip.dataset.verified ?? "", members: chip.dataset.members ?? ""
    }))
  }));
}

/** The scrubber's position and count (0 and 0 before any frame). */
export function societyScrubberOnPage(page: Page): Promise<{ readonly position: number; readonly count: number; readonly meta: string }> {
  return page.evaluate(() => {
    const strip = document.querySelector<HTMLElement>('[data-testid="society-scrubber"]');
    return {
      position: Number(strip?.dataset.position ?? 0), count: Number(strip?.dataset.count ?? 0),
      meta: document.querySelector('[data-testid="society-meta"]')?.textContent ?? ""
    };
  });
}
