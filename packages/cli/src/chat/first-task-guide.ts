import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

/** Keep the launch inspection cheap: top-level names only, never a recursive walk. */
export const WORKSPACE_CENSUS_LIMIT = 200;

export interface WorkspaceEntry {
  readonly name: string;
  readonly isFile: boolean;
}

export interface WorkspaceCensus {
  readonly complete: boolean;
  readonly hasGit: boolean;
  readonly totalFiles: number;
  readonly pdfs: number;
  readonly spreadsheets: number;
  readonly notes: number;
  readonly images: number;
}

const PDF_EXTENSIONS = new Set([".pdf"]);
const SPREADSHEET_EXTENSIONS = new Set([".csv", ".tsv", ".xls", ".xlsx"]);
const NOTE_EXTENSIONS = new Set([".doc", ".docx", ".md", ".ppt", ".pptx", ".rtf", ".txt"]);
const IMAGE_EXTENSIONS = new Set([".gif", ".jpeg", ".jpg", ".png", ".webp"]);
const DOCUMENT_EXTENSIONS = new Set([
  ...PDF_EXTENSIONS,
  ...SPREADSHEET_EXTENSIONS,
  ...NOTE_EXTENSIONS,
  ...IMAGE_EXTENSIONS,
]);

function extension(name: string): string {
  return path.extname(name).toLowerCase();
}

/** Purely classify a bounded list of top-level entries. */
export function censusWorkspaceEntries(
  entries: readonly WorkspaceEntry[],
  hasGit: boolean,
): WorkspaceCensus {
  const files = entries.filter((entry) => entry.isFile && !entry.name.startsWith("."));
  let pdfs = 0;
  let spreadsheets = 0;
  let notes = 0;
  let images = 0;
  for (const file of files) {
    const ext = extension(file.name);
    if (PDF_EXTENSIONS.has(ext)) pdfs += 1;
    if (SPREADSHEET_EXTENSIONS.has(ext)) spreadsheets += 1;
    if (NOTE_EXTENSIONS.has(ext)) notes += 1;
    if (IMAGE_EXTENSIONS.has(ext)) images += 1;
  }
  return {
    complete: true,
    hasGit,
    totalFiles: files.length,
    pdfs,
    spreadsheets,
    notes,
    images,
  };
}

/** Read only enough workspace shape to decide whether a non-code starter screen is useful. */
export function readWorkspaceCensus(workspace: string): WorkspaceCensus | undefined {
  try {
    const entries = readdirSync(workspace, { withFileTypes: true });
    if (entries.length > WORKSPACE_CENSUS_LIMIT) return undefined;
    return censusWorkspaceEntries(
      entries.map((entry) => ({ name: entry.name, isFile: entry.isFile() })),
      entries.some((entry) => entry.name === ".git"),
    );
  } catch {
    return undefined;
  }
}

/** A document/data folder is useful only when the census is complete and has no repository marker. */
export function isDocumentWorkspace(
  census: WorkspaceCensus | undefined,
): census is WorkspaceCensus {
  if (census === undefined || !census.complete || census.hasGit || census.totalFiles === 0)
    return false;
  const documentFiles = census.pdfs + census.spreadsheets + census.notes + census.images;
  return documentFiles / census.totalFiles >= 0.6;
}

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Three short starter lines for a document folder. Welcome and `/first-task` deliberately share this output. */
export function firstTaskLines(census: WorkspaceCensus): readonly string[] {
  const pdfLine =
    census.pdfs > 0
      ? `${countLabel(census.pdfs, "PDF")} → compare them in one table — shows the plan first`
      : "documents → compare them in one table — shows the plan first";
  const spreadsheetLine =
    census.spreadsheets > 0
      ? `${countLabel(census.spreadsheets, "spreadsheet")} → merge + summary sheet — shows the plan first`
      : "spreadsheets → merge + summary sheet — shows the plan first";
  const notesLine =
    census.notes > 0
      ? `${countLabel(census.notes, "note")} → turn them into a weekly report — shows the plan first`
      : census.images > 0
        ? `${countLabel(census.images, "image")} → make a visual brief — shows the plan first`
        : "notes → turn them into a weekly report — shows the plan first";
  return [pdfLine, spreadsheetLine, notesLine];
}

export function workspaceHasGit(workspace: string): boolean {
  try {
    return existsSync(path.join(workspace, ".git"));
  } catch {
    return false;
  }
}
