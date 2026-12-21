import { describe, expect, it } from "vitest";
import * as gateway from "./index.js";
import { dropAttachedClaim, fileNotSentNotice, fileTypeLabel, formatFileSize, withNotSentNotice, type FileNotSent, type FileNotSentReason } from "./files.js";

const MIB = 1024 * 1024;
const REASONS: FileNotSentReason[] = ["too_large", "too_many", "total_too_large", "platform_type", "platform_size", "platform_total",
  "permission", "upload_refused", "damaged", "no_file_support"];
const BANNED = /\b(never|until|yet|always|still|now)\b|no longer/i;

describe("formatFileSize", () => {
  it("uses base 1024 with bytes, KB and MB", () => {
    expect(formatFileSize(601)).toBe("601 bytes");
    expect(formatFileSize(1)).toBe("1 byte");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(300 * 1024)).toBe("300 KB");
    expect(formatFileSize(20 * MIB)).toBe("20 MB");
    expect(formatFileSize(1 * MIB)).toBe("1 MB");
    expect(formatFileSize(2.5 * MIB)).toBe("2.5 MB");
  });
  it("takes one decimal within 10% of the limit it is compared with", () => {
    expect(formatFileSize(22_020_096, 20 * MIB)).toBe("21.0 MB");
    expect(formatFileSize(22_020_096)).toBe("21 MB");
    expect(formatFileSize(30 * MIB, 20 * MIB)).toBe("30 MB");
  });
});

describe("fileTypeLabel", () => {
  it("maps the known types and falls back to file", () => {
    expect(fileTypeLabel("image/png")).toBe("PNG image");
    expect(fileTypeLabel("image/jpeg")).toBe("JPEG image");
    expect(fileTypeLabel("application/pdf")).toBe("PDF document");
    expect(fileTypeLabel("application/zip")).toBe("ZIP archive");
    expect(fileTypeLabel("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe("Word document");
    expect(fileTypeLabel("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("Excel spreadsheet");
    expect(fileTypeLabel("application/vnd.openxmlformats-officedocument.presentationml.presentation")).toBe("PowerPoint presentation");
    expect(fileTypeLabel("text/csv")).toBe("CSV file");
    expect(fileTypeLabel("audio/ogg")).toBe("audio file");
    expect(fileTypeLabel("video/mp4")).toBe("MP4 video");
    expect(fileTypeLabel("application/octet-stream")).toBe("file");
    expect(fileTypeLabel("")).toBe("file");
  });
});

describe("fileNotSentNotice", () => {
  it("one file: name, label, size only when size is the reason", () => {
    expect(fileNotSentNotice([{ filename: "lakeside-weekly-report.pdf", mimeType: "application/pdf", reason: "platform_type", platform: "Teams",
      accepted: "PNG, JPEG or GIF images (up to 1 MB)" }])).toBe(
      "I couldn't attach lakeside-weekly-report\u200b.pdf: this app sends only PNG, JPEG or GIF images (up to 1 MB) in Teams. Want me to paste its content here as text?");
    expect(fileNotSentNotice([{ filename: "lakeside-export-archive.zip", mimeType: "application/zip", bytes: 22_020_096, reason: "too_large", limitBytes: 20 * MIB }])).toBe(
      "Not attached: lakeside-export-archive\u200b.zip (ZIP archive, 21.0 MB). It is over this app's 20 MB limit for one file. Ask me for a smaller or split copy.");
    expect(fileNotSentNotice([{ filename: "lakeside-floor-plan.pdf", mimeType: "application/pdf", bytes: 601, reason: "upload_refused", platform: "WhatsApp" }])).toBe(
      "Not attached: lakeside-floor-plan\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.");
  });
  it("covers every reason with a why and a next step", () => {
    for (const reason of REASONS) {
      const text = fileNotSentNotice([{ filename: "a.bin", reason, platform: "Slack", limitBytes: 20 * MIB, accepted: "PNG images", bytes: 5 * MIB }]);
      // A one-file type refusal says it was not attached and why, then offers to paste the content; every other reason keeps the Not attached form.
      if (reason === "platform_type") expect(text.startsWith("I couldn't attach a\u200b.bin: ") && text.endsWith(" Want me to paste its content here as text?")).toBe(true);
      else expect(text.startsWith("Not attached: a\u200b.bin (file")).toBe(true);
      expect(text).toMatch(reason === "platform_type" ? /Want me to / : /Ask /);
      expect(text).not.toMatch(BANNED);
    }
  });
  it("two or more files: a count line, one line each, the distinct next steps once", () => {
    const items: FileNotSent[] = [
      { filename: "one.zip", mimeType: "application/zip", bytes: 21 * MIB, reason: "too_large", limitBytes: 20 * MIB },
      { filename: "two.zip", mimeType: "application/zip", bytes: 25 * MIB, reason: "too_large", limitBytes: 20 * MIB },
      { filename: "three.png", mimeType: "image/png", reason: "too_many" }];
    const lines = fileNotSentNotice(items).split("\n");
    expect(lines[0]).toBe("Not attached: 3 files.");
    expect(lines[1]).toBe("- one\u200b.zip (ZIP archive, 21.0 MB): It is over this app's 20 MB limit for one file");
    expect(lines[3]).toBe("- three\u200b.png (PNG image): This app sends at most 10 files in one reply");
    expect(lines[4]).toBe("Ask me for a smaller or split copy. Ask me for the rest in another message.");
  });
  it("is empty for no files", () => { expect(fileNotSentNotice([])).toBe(""); });
  it("no person-visible string has never, until, yet, always, no longer or now", () => {
    for (const reason of REASONS) {
      expect(fileNotSentNotice([{ filename: "a", reason, platform: "Teams", limitBytes: MIB, accepted: "PNG images" }])).not.toMatch(BANNED);
      expect(fileNotSentNotice([{ filename: "a", reason, platform: "Teams" }, { filename: "b", reason, platform: "Teams" }])).not.toMatch(BANNED);
    }
  });
});

describe("withNotSentNotice", () => {
  it("puts the notice after the text when something was sent and before it otherwise; empty parts are dropped", () => {
    expect(withNotSentNotice("Text.", "Not attached: a.", true)).toBe("Text.\n\nNot attached: a.");
    expect(withNotSentNotice("Text.", "Not attached: a.", false)).toBe("Not attached: a.\n\nText.");
    expect(withNotSentNotice("", "Not attached: a.", false)).toBe("Not attached: a.");
    expect(withNotSentNotice("Text.", "", true)).toBe("Text.");
  });
});

describe("fileNotSentLine alias and exports", () => {
  it("keeps the deprecated alias and exports the new helpers", () => {
    expect(gateway.fileNotSentLine("a.zip", "too large")).toMatch(/^Not attached: a\u200b\.zip/);
    for (const name of ["formatFileSize", "fileTypeLabel", "fileNotSentNotice", "withNotSentNotice", "dropAttachedClaim", "telegramPlainText"]) {
      expect(typeof (gateway as Record<string, unknown>)[name], name).toBe("function");
    }
  });
});

describe("dropAttachedClaim (narrow: only the sentence that claims the refused file is attached)", () => {
  const refused = (filename: string): FileNotSent => ({ filename, mimeType: "application/pdf", reason: "platform_type", platform: "Teams" });
  it("match: drops the one sentence that names the refused file and says attached", () => {
    expect(dropAttachedClaim("Here is the summary. The weekly ops report is attached. Thanks!", [refused("weekly-ops-report.pdf")])).toBe("Here is the summary. Thanks!");
    expect(dropAttachedClaim("I attached lakeside-weekly-report.pdf for you.", [refused("lakeside-weekly-report.pdf")])).toBe("");
  });
  it("match: the single 'attached' sentence when exactly one file was refused", () => {
    expect(dropAttachedClaim("The report is attached. It covers June.", [refused("q2.pdf")])).toBe("It covers June.");
  });
  it("no match: text is untouched (no refused name, two attached sentences, or no attached claim)", () => {
    expect(dropAttachedClaim("The chart is attached. The data is attached.", [refused("report.pdf")])).toBe("The chart is attached. The data is attached.");
    expect(dropAttachedClaim("Here is a summary of the report.", [refused("report.pdf")])).toBe("Here is a summary of the report.");
    expect(dropAttachedClaim("The report is attached.", [])).toBe("The report is attached.");
  });
  it("two files refused: only a sentence that names one of them goes, and an unnamed 'attached' stays", () => {
    const both = [refused("alpha-plan.pdf"), refused("beta-plan.pdf")];
    expect(dropAttachedClaim("Alpha plan is attached. Done.", both)).toBe("Done.");
    expect(dropAttachedClaim("Both plans are attached. Done.", both)).toBe("Both plans are attached. Done.");
    expect(dropAttachedClaim("Alpha plan is attached. Beta plan is attached.", both)).toBe("Alpha plan is attached. Beta plan is attached.");
  });
});

describe("dropAttachedClaim: a sentence that hands over the refused file (grade r1 fix b, s4)", () => {
  const refused = (filename: string): FileNotSent => ({ filename, mimeType: "application/zip", reason: "too_large", platform: "Slack", bytes: 22020096 });
  it("drops a 'Here is the ...' sentence when it is the only claim and one file was refused", () => {
    expect(dropAttachedClaim("Here is the export and its chart.", [refused("lakeside-export-archive.zip")])).toBe("");
    expect(dropAttachedClaim("Here's your export. It has 4,210 rows.", [refused("lakeside-export-archive.zip")])).toBe("It has 4,210 rows.");
    expect(dropAttachedClaim("Here are the files you asked for.\nThe archive is big.", [refused("lakeside-export-archive.zip")])).toBe("The archive is big.");
  });
  it("keeps a sentence that introduces new content: an indefinite article, or a colon before inline content", () => {
    expect(dropAttachedClaim("Here is a summary of the export.", [refused("lakeside-export-archive.zip")])).toBe("Here is a summary of the export.");
    expect(dropAttachedClaim("Here is the breakdown: 4,210 rows.", [refused("lakeside-export-archive.zip")])).toBe("Here is the breakdown: 4,210 rows.");
  });
  it("two claims and no name: the text is untouched", () => {
    expect(dropAttachedClaim("Here is the export. The chart is attached.", [refused("lakeside-export-archive.zip")])).toBe("Here is the export. The chart is attached.");
  });
});

describe("dropAttachedClaim keeps lines that are not the claim", () => {
  it("never removes a heading, list or other line with no end punctuation", () => {
    expect(dropAttachedClaim("Summary of results\n\n- item one\n- item two\n\nI attached the chart.", [{ filename: "chart.png" }])).toBe("Summary of results\n\n- item one\n- item two");
    expect(dropAttachedClaim("Revenue rose 4%. Churn fell.\n\n- Q1 up\n- Q2 up\n\nSee the attached chart", [{ filename: "chart.png" }])).toBe("Revenue rose 4%. Churn fell.\n\n- Q1 up\n- Q2 up");
  });
});

// What a chat client reads as a link: labels joined by a dot or a dot lookalike, a `://`, a scheme word with its colon, or `www.`.
// A zero-width space (U+200B) between a label and the dot, slash or colon after it breaks each of these.
const DOT = "[.\\u2024\\ufe52\\uff0e\\u3002\\uff61]", SLASH = "[/\\u2215\\u2044\\u29f8\\uff0f]";
const LINK_TOKEN = new RegExp(`[\\p{L}\\p{N}_-]+(?:${DOT}[\\p{L}\\p{N}_-]+)+|:${SLASH}{2}|\\b(?:https?|hxxps?|ftp):|\\bwww${DOT}`, "iu");
const LINKY = ["evil.com/x", "evil\u2024com", "evil\ufe52com", "evil\uff0ecom", "hxxp://evil.test/x"];
const visible = (text: string) => text.replace(/\u200b/g, "");
const DAMAGED_TAIL = " (file). The file data was damaged. Ask me to make it again.";
const notAttachedName = (filename: string) => {
  const notice = fileNotSentNotice([{ filename, reason: "damaged" }]);
  expect(notice.startsWith("Not attached: ") && notice.endsWith(DAMAGED_TAIL), notice).toBe(true);
  return notice.slice("Not attached: ".length, -DAMAGED_TAIL.length);
};

describe("file names in the Not attached notice are plain text, not links", () => {
  it("a name that looks like a domain or a URL has no auto-link token, for one file and for several", () => {
    for (const name of LINKY) {
      const one = fileNotSentNotice([{ filename: name, reason: "upload_refused", platform: "Slack" }]);
      expect(one.startsWith("Not attached: "), name).toBe(true);
      expect(one, name).not.toMatch(LINK_TOKEN);
      const several = fileNotSentNotice([{ filename: name, reason: "damaged" }, { filename: `b-${name}`, reason: "too_many" }]);
      expect(several, name).not.toMatch(LINK_TOKEN);
      expect(visible(several), name).toContain(`- b-${name.normalize("NFKC")} (file): `);
    }
  });
  it("lookalike dots and slashes fold to ASCII first, and every dot and slash between two characters gets a zero-width space", () => {
    expect(notAttachedName("evil\u2024com")).toBe("evil\u200b.com");
    expect(notAttachedName("evil\ufe52com")).toBe("evil\u200b.com");
    expect(notAttachedName("evil\uff0ecom\uff0fx")).toBe("evil\u200b.com\u200b/x");
    expect(notAttachedName("evil\u3002com")).toBe("evil\u200b\u3002com");
    expect(notAttachedName("evil\uff61com")).toBe("evil\u200b\u3002com");
    expect(notAttachedName("evil.com\u2215x\u2044y\u29f8z")).toBe("evil\u200b.com\u200b\u2215x\u200b\u2044y\u200b\u29f8z");
  });
  it("breaks :// and the scheme-like prefixes http, https, hxxp, ftp and www", () => {
    expect(notAttachedName("hxxp://evil.test/x")).toBe("hxxp\u200b:\u200b/\u200b/evil\u200b.test\u200b/x");
    expect(notAttachedName("HTTPS://evil.test")).toBe("HTTPS\u200b:\u200b/\u200b/evil\u200b.test");
    expect(notAttachedName("ftp:evil")).toBe("ftp\u200b:evil");
    expect(notAttachedName("see http:")).toBe("see http\u200b:");
    expect(notAttachedName("www.evil.test")).toBe("www\u200b.evil\u200b.test");
    expect(notAttachedName("go www\uff0e")).toBe("go www\u200b.");
    expect(notAttachedName("evil\uff1a\uff0f\uff0fx")).toBe("evil:\u200b/\u200b/x");
    for (const name of ["hxxp://evil.test/x", "HTTPS://evil.test", "ftp:evil", "www.evil.test", "evil\uff1a\uff0f\uff0fx"]) {
      expect(notAttachedName(name), name).not.toMatch(LINK_TOKEN);
    }
  });
  it("a plain name keeps its visible characters: only zero-width spaces are added, and none at the end", () => {
    expect(notAttachedName("report.pdf")).toBe("report\u200b.pdf");
    expect(visible(notAttachedName("lakeside-weekly-report.pdf"))).toBe("lakeside-weekly-report.pdf");
    expect(notAttachedName("notes: draft v2.txt")).toBe("notes: draft v2\u200b.txt");
    expect(notAttachedName("report.")).toBe("report.");
    expect(notAttachedName("report\u200b")).toBe("report");
  });
  it("a format character such as U+FEFF next to a dot counts as a character, not a space, so the dot still gets its zero-width space", () => {
    expect(notAttachedName("evil\ufeff.com")).toBe("evil\ufeff\u200b.com");
    expect(notAttachedName("evil.\ufeffcom")).toBe("evil\u200b.\ufeffcom");
    expect(notAttachedName("login\ufeff.evil\ufeff.com/x")).toBe("login\ufeff\u200b.evil\ufeff\u200b.com\u200b/x");
    expect(notAttachedName("evil\u00a0.com")).toBe("evil\u00a0.com".normalize("NFKC"));
  });
  it("the gateway exports the one helper both notices use", () => {
    const linkSafeName = (gateway as Record<string, unknown>).linkSafeName as ((name: string) => string) | undefined;
    expect(typeof linkSafeName).toBe("function");
    expect(linkSafeName?.("evil\u2024com/x")).toBe("evil\u200b.com\u200b/x");
  });
});

describe("polish", () => {
  it("polish: one file of an unsupported type says why, with This lower-cased, then offers to paste it (s6)", () => {
    expect(fileNotSentNotice([{ filename: "lakeside-weekly-report.pdf", mimeType: "application/pdf", reason: "platform_type", platform: "Teams",
      accepted: "PNG, JPEG or GIF images (up to 1 MB)" }])).toBe(
      "I couldn't attach lakeside-weekly-report\u200b.pdf: this app sends only PNG, JPEG or GIF images (up to 1 MB) in Teams. Want me to paste its content here as text?");
  });
  it("polish: a type refusal with no accepted list says the platform rejected it, the platform name keeps its capital", () => {
    expect(fileNotSentNotice([{ filename: "lakeside-floor-plan.pdf", mimeType: "application/pdf", bytes: 601, reason: "platform_type", platform: "WhatsApp" }])).toBe(
      "I couldn't attach lakeside-floor-plan\u200b.pdf: WhatsApp rejected it as an unsupported file type. Want me to paste its content here as text?");
  });
  it("polish: a size refusal with no limit says the platform rejected it as too large, with the split copy next step", () => {
    expect(fileNotSentNotice([{ filename: "site-video.mp4", mimeType: "video/mp4", bytes: 6 * MIB, reason: "platform_size", platform: "WhatsApp" }])).toBe(
      "Not attached: site-video\u200b.mp4 (MP4 video, 6 MB). WhatsApp rejected it as too large. Ask me for a smaller or split copy.");
  });
  it("polish: a size refusal with a limit (Teams) keeps its wording", () => {
    expect(fileNotSentNotice([{ filename: "big.png", mimeType: "image/png", bytes: MIB + 5, reason: "platform_size", platform: "Teams", limitBytes: MIB }])).toBe(
      "Not attached: big\u200b.png (PNG image, 1.0 MB). It is over this app's 1 MB limit for images in Teams. Ask me for a smaller image.");
  });
  it("polish: several files keep the Not attached form, a type refusal included", () => {
    expect(fileNotSentNotice([
      { filename: "a.pdf", mimeType: "application/pdf", reason: "platform_type", platform: "WhatsApp" },
      { filename: "b.zip", mimeType: "application/zip", bytes: 6 * MIB, reason: "platform_size", platform: "WhatsApp" }])).toBe(
      "Not attached: 2 files.\n- a\u200b.pdf (PDF document): WhatsApp rejected it as an unsupported file type\n- b\u200b.zip (ZIP archive, 6 MB): WhatsApp rejected it as too large\n" +
      "Ask me to put the content here as text. Ask me for a smaller or split copy.");
  });
  it("polish: an upload refusal keeps the Not attached form and its wording", () => {
    expect(fileNotSentNotice([{ filename: "lakeside-floor-plan.pdf", mimeType: "application/pdf", bytes: 601, reason: "upload_refused", platform: "WhatsApp" }])).toBe(
      "Not attached: lakeside-floor-plan\u200b.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.");
  });
  it("polish: the offer drops the model's claim that the file is attached, as the Not attached notice does", () => {
    const refused = [{ filename: "lakeside-weekly-report.pdf", reason: "platform_type" as const }];
    expect(withNotSentNotice(dropAttachedClaim("The weekly ops report is attached.", refused), fileNotSentNotice([{ ...refused[0]!, mimeType: "application/pdf", platform: "Teams",
      accepted: "PNG, JPEG or GIF images (up to 1 MB)" }]), false)).toBe(
      "I couldn't attach lakeside-weekly-report\u200b.pdf: this app sends only PNG, JPEG or GIF images (up to 1 MB) in Teams. Want me to paste its content here as text?");
  });
  it("polish: the offer and the new wording carry none of the banned words", () => {
    for (const item of [{ filename: "a", reason: "platform_type" as const, platform: "WhatsApp" }, { filename: "a", reason: "platform_size" as const, platform: "WhatsApp" }]) {
      expect(fileNotSentNotice([item])).not.toMatch(BANNED);
    }
  });
});

// Blind grade t13 (s6): a one-file type refusal states the non-delivery and its reason first, then the offer to paste the content.
describe("t13-fix", () => {
  const NOT_DELIVERED = /(couldn't|could not|can't|cannot|didn't|did not) attach|(wasn't|was not|isn't|is not|not) (attached|sent)/i;
  const offerAfterWhy = (text: string, name: string, why: RegExp) => {
    const plain = text.replace(/\u200b/g, ""), offer = plain.search(/paste/i);
    expect(offer, "the notice still offers to paste the content").toBeGreaterThan(0);
    const nd = plain.search(NOT_DELIVERED), reason = plain.search(why), named = plain.indexOf(name);
    expect(nd, "the non-delivery is stated").toBeGreaterThanOrEqual(0);
    expect(reason, "the reason is stated").toBeGreaterThanOrEqual(0);
    expect(named, "the file is named").toBeGreaterThanOrEqual(0);
    expect(nd, "the non-delivery comes before the offer").toBeLessThan(offer);
    expect(reason, "the reason comes before the offer").toBeLessThan(offer);
    expect(named, "the file is named before the offer").toBeLessThan(offer);
    expect(plain.startsWith("Want me to paste")).toBe(false);
  };
  it("t13-fix C: a Teams type refusal says the file was not attached and why before the offer to paste it", () => {
    const text = fileNotSentNotice([{ filename: "lakeside-weekly-report.pdf", mimeType: "application/pdf", reason: "platform_type", platform: "Teams",
      accepted: "PNG, JPEG or GIF images (up to 1 MB)" }]);
    offerAfterWhy(text, "lakeside-weekly-report.pdf", /sends only PNG, JPEG or GIF images \(up to 1 MB\) in Teams/i);
    expect(text).not.toMatch(BANNED);
  });
  it("t13-fix C: a WhatsApp unsupported-type refusal shares the order: non-delivery and reason, then the offer", () => {
    const text = fileNotSentNotice([{ filename: "lakeside-floor-plan.pdf", mimeType: "application/pdf", reason: "platform_type", platform: "WhatsApp" }]);
    offerAfterWhy(text, "lakeside-floor-plan.pdf", /WhatsApp rejected it as an unsupported file type/i);
    expect(text).not.toMatch(BANNED);
  });
});

describe("dropAttachedClaim keeps a Here is sentence that carries its own answer", () => {
  const zip = [{ filename: "lakeside-export-archive.zip" }];
  it("keeps an answer set off by a dash or a semicolon after Here is", () => {
    expect(dropAttachedClaim("Here is your result — queue depth fell by 30%.", zip)).toBe("Here is your result — queue depth fell by 30%.");
    expect(dropAttachedClaim("Here's the good news – no customer data was lost.", zip)).toBe("Here's the good news – no customer data was lost.");
    expect(dropAttachedClaim("Here is the short version; the queue is back to normal.", zip)).toBe("Here is the short version; the queue is back to normal.");
  });
  it("still drops the hand-over sentence of the s4 reply", () => {
    expect(dropAttachedClaim("Here is the export and its chart.", zip)).toBe("");
  });
});

describe("round 4 RED", () => {
  it("r4: an upload refusal offers a retry of that file; a type refusal keeps the paste offer", () => {
    const plan = { filename: "lakeside-floor-plan.pdf", mimeType: "application/pdf", reason: "upload_refused", platform: "WhatsApp" } as const;
    expect(fileNotSentNotice([plan])).toBe("Not attached: lakeside-floor-plan​.pdf (PDF document). WhatsApp could not accept this file. Ask me to send just this file again.");
    expect(fileNotSentNotice([plan, { ...plan, filename: "report.pdf" }])).toMatch(/\nAsk me to send just those files again\.$/);
    expect(fileNotSentNotice([{ ...plan, reason: "platform_type" }])).toBe(
      "I couldn't attach lakeside-floor-plan​.pdf: WhatsApp rejected it as an unsupported file type. Want me to paste its content here as text?");
  });
  it("r4: a list with one upload refusal among other causes names the file to send again", () => {
    expect(fileNotSentNotice([
      { filename: "a.zip", mimeType: "application/zip", bytes: 6 * MIB, reason: "platform_size", platform: "WhatsApp" },
      { filename: "plan.pdf", mimeType: "application/pdf", reason: "upload_refused", platform: "WhatsApp" }])).toBe(
      "Not attached: 2 files.\n- a\u200b.zip (ZIP archive, 6 MB): WhatsApp rejected it as too large\n- plan\u200b.pdf (PDF document): WhatsApp could not accept this file\n" +
      "Ask me for a smaller or split copy. Ask me to send just plan\u200b.pdf again.");
  });
});
