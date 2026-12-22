import { describe, expect, it, vi } from "vitest";
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";
import {
  BROWSER_CHALLENGE_DETAIL_MARKER,
  browserChallengeDetail,
  browserChallengeVendor,
  browserTimingDetail,
} from "./browser-challenge-card.js";

const challenge = (vendor: string) => ({
  url: "https://www.google.com/search?q=ios+version",
  title: "https://www.google.com/sorry/index",
  challengeNotice: {
    protocol: "omega-browser-challenge-notice/v1",
    status: "anti-bot-challenge",
    vendor,
    selfClearing: false,
    message: "This origin served an anti-bot challenge instead of the page.",
    requiredStrategyChange: "Reach the fact from a different origin.",
  },
});

describe("browser challenge card", () => {
  it("names the vendor from the provider's structured notice", () => {
    expect(browserChallengeVendor(challenge("recaptcha"))).toBe("recaptcha");
    expect(browserChallengeVendor(challenge("cloudflare"))).toBe("cloudflare");
  });

  // The regression this whole module exists for: a wall arrives on a SUCCEEDING call, so nothing in
  // the ordinary card rendering distinguished it. Three corpus-10k attempts were counted as browser
  // capability failures because of it.
  it("leads with the marker and keeps the refused call behind it", () => {
    const detail = browserChallengeDetail("google.com/search", challenge("recaptcha"));

    expect(detail).toBe(`${BROWSER_CHALLENGE_DETAIL_MARKER}recaptcha · google.com/search`);
    // Both halves matter: THAT it refused, and WHICH call it refused.
    expect(detail).toContain("google.com/search");
  });

  // The card header renders `truncate-end`, and a live browser call's detail is its raw argument
  // JSON — long enough on its own to fill the line. A trailing marker would be cut off exactly on
  // the cards that carry it, and the harness classification downstream would see nothing.
  it("survives a detail long enough to truncate the header", () => {
    const longArgs = JSON.stringify({
      includeHtml: false,
      includeAccessibilitySnapshot: true,
      maxTextChars: 20000,
      url: "https://www.google.com/search?q=what+is+the+newest+ios+version+released+by+apple",
    });

    const detail = browserChallengeDetail(longArgs, challenge("recaptcha")) ?? "";

    expect(detail.startsWith(BROWSER_CHALLENGE_DETAIL_MARKER)).toBe(true);
    // Truncating to a realistic header width still leaves the marker and its vendor intact.
    expect(detail.slice(0, 60)).toContain("recaptcha");
  });

  it("stands alone when the tool call had no detail to decorate", () => {
    expect(browserChallengeDetail(undefined, challenge("cloudflare")))
      .toBe(`${BROWSER_CHALLENGE_DETAIL_MARKER}cloudflare`);
    expect(browserChallengeDetail("", challenge("cloudflare")))
      .toBe(`${BROWSER_CHALLENGE_DETAIL_MARKER}cloudflare`);
  });

  it("leaves an ordinary result completely untouched", () => {
    expect(browserChallengeDetail("example.com", { url: "https://example.com", textPreview: "Hello" }))
      .toBe("example.com");
    expect(browserChallengeVendor({ url: "https://example.com" })).toBeUndefined();
    expect(browserChallengeVendor(undefined)).toBeUndefined();
    expect(browserChallengeVendor("a string result")).toBeUndefined();
  });

  it("surfaces the slowest measured browser phase", () => {
    expect(browserTimingDetail({
      timing: { durationMs: 1_250, slowestPhase: "navigation", slowestPhaseMs: 1_100, phases: { navigation: 1_100 } },
    })).toBe("slowest navigation (1.1s)");
    expect(browserTimingDetail({ timing: { slowestPhase: "snapshot" } })).toBeUndefined();
  });

  // The classification excuses an attempt from the capability denominator, so it must be impossible
  // to reach with page text. Only the provider's typed notice may produce it.
  it("never fires on page prose that merely mentions a bot check", () => {
    const article = {
      url: "https://news.example.test/story",
      title: "How reCAPTCHA works",
      textPreview:
        "Performing security verification is the phrase Cloudflare shows. Sites report unusual traffic and " +
        "ask you to verify you are human before continuing.",
    };

    expect(browserChallengeVendor(article)).toBeUndefined();
    expect(browserChallengeDetail("news.example.test", article)).toBe("news.example.test");
  });

  it("ignores a malformed or mislabelled notice rather than guessing", () => {
    expect(browserChallengeVendor({ challengeNotice: { status: "semantic-progress", vendor: "cloudflare" } }))
      .toBeUndefined();
    expect(browserChallengeVendor({ challengeNotice: "anti-bot-challenge" })).toBeUndefined();
    // A notice with no readable vendor is still a wall; it is reported as one, unnamed.
    expect(browserChallengeVendor({ challengeNotice: { status: "anti-bot-challenge" } })).toBe("unknown");
  });
});


it("DX9-B06 renders a real provider snapshot of a vendor article without a blocked marker", async () => {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  // Replace only the page acquisition seam: snapshot and its classifier are real, no browser launches.
  const page = {
    url: () => "https://docs.example.test/integration",
    title: async () => "reCAPTCHA integration guide",
    locator: () => ({ innerText: async () => "This article explains client configuration and server response formats." }),
    evaluate: async () => { throw new Error("No DOM collectors in this text-only fixture"); },
  };
  const getPage = vi.spyOn(provider as unknown as { getPage(): Promise<unknown> }, "getPage")
    .mockResolvedValue(page);
  try {
    const snapshot = await provider.snapshot({
      action: "snapshot", includeAccessibilitySnapshot: false, trackSemanticProgress: false,
    });
    expect(snapshot.challengeNotice).toBeUndefined();
    expect(browserChallengeVendor(snapshot)).toBeUndefined();
    expect(browserChallengeDetail("docs.example.test/integration", snapshot)).toBe("docs.example.test/integration");
    expect(snapshot.textPreview).toContain("client configuration");
  } finally {
    getPage.mockRestore();
    await provider.close();
  }
});
