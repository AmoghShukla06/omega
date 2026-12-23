import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ensurePrivateOmegaDir } from "../omega-dir.js";
import type { ComposerDraft } from "./composer-draft.js";
import type { CollapsedPaste } from "./paste-collapse.js";

/** Keep a crash-safe, bounded copy of the line the operator has not submitted yet. */
export const COMPOSER_DRAFT_MAX_BYTES = 1_048_576;

export interface ComposerDraftStore {
  readonly load: (sessionId: string) => ComposerDraft | undefined;
  readonly save: (sessionId: string, draft: ComposerDraft) => void;
  readonly clear: (sessionId: string) => void;
}

/** Drafts are keyed by a digest so a session id can never become a path component. */
function omegaHome(env: NodeJS.ProcessEnv): string {
  const override = env.OMEGA_HOME?.trim();
  const base =
    override === undefined || override.length === 0
      ? path.join(env.HOME?.trim() || homedir(), ".omega")
      : path.resolve(override);
  const profile = env.OMEGA_PROFILE?.trim().toLowerCase();
  return profile !== undefined && /^(?!default$)[a-z0-9][a-z0-9_-]{0,63}$/.test(profile)
    ? path.join(base, "profiles", profile)
    : base;
}

export function tuiComposerDraftFilePath(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return path.join(omegaHome(env), "composer-drafts", `${key}.json`);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseDraft(raw: string): ComposerDraft | undefined {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value === null || typeof value !== "object" || typeof value.text !== "string")
      return undefined;
    const pastes = Array.isArray(value.pastes)
      ? value.pastes.flatMap((entry): CollapsedPaste[] => {
          if (entry === null || typeof entry !== "object") return [];
          const item = entry as Record<string, unknown>;
          return typeof item.placeholder === "string" && typeof item.payload === "string"
            ? [{ placeholder: item.placeholder, payload: item.payload }]
            : [];
        })
      : [];
    const held = stringOrUndefined(value.held);
    const boundary = stringOrUndefined(value.boundary);
    return {
      text: value.text,
      ...(held !== undefined ? { held } : {}),
      ...(boundary !== undefined ? { boundary } : {}),
      pastes,
    };
  } catch {
    return undefined;
  }
}

export function fileComposerDraftStore(
  env: NodeJS.ProcessEnv = process.env,
  maxBytes = COMPOSER_DRAFT_MAX_BYTES,
): ComposerDraftStore {
  const fileFor = (sessionId: string): string => tuiComposerDraftFilePath(sessionId, env);
  return {
    load: (sessionId) => {
      try {
        const file = fileFor(sessionId);
        const raw = readFileSync(file, "utf8");
        if (Buffer.byteLength(raw, "utf8") > maxBytes) return undefined;
        return parseDraft(raw);
      } catch {
        return undefined;
      }
    },
    save: (sessionId, draft) => {
      const file = fileFor(sessionId);
      const body = JSON.stringify({
        text: draft.text,
        ...(draft.held !== undefined ? { held: draft.held } : {}),
        ...(draft.boundary !== undefined ? { boundary: draft.boundary } : {}),
        pastes: draft.pastes,
      });
      if (Buffer.byteLength(body, "utf8") > maxBytes) return;
      try {
        ensurePrivateOmegaDir(path.dirname(file));
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, `${body}\n`, { encoding: "utf8", mode: 0o600 });
        // A same-directory rename makes a complete draft visible after a crash, never a partial JSON.
        renameSync(temporary, file);
      } catch {
        try {
          rmSync(`${file}.${process.pid}.tmp`, { force: true });
        } catch {
          /* fail-soft */
        }
      }
    },
    clear: (sessionId) => {
      try {
        rmSync(fileFor(sessionId), { force: true });
      } catch {
        /* fail-soft */
      }
    },
  };
}

/** Test and embedded surfaces can opt into the same behavior without touching disk. */
export function memoryComposerDraftStore(
  initial: ReadonlyMap<string, ComposerDraft> = new Map(),
): ComposerDraftStore {
  const drafts = new Map(initial);
  return {
    load: (sessionId) => drafts.get(sessionId),
    save: (sessionId, draft) => drafts.set(sessionId, draft),
    clear: (sessionId) => drafts.delete(sessionId),
  };
}
