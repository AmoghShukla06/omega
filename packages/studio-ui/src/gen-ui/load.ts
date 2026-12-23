// Reading an entry's generative UI: its bundle list (GET /studio/v1/entries/{entryId}/ui, JSON) and a bundle's JS
// (GET .../ui/{file}, text), both with Studio's authenticated client. The JS is only ever handed to the sandboxed frame.
import type { StudioClient } from "@omega/studio-protocol/client";
import type { StudioConnection } from "../connection/connection.js";
import type { StudioEntryUi, StudioUiBuildError, StudioUiBundle } from "./protocol.js";
import { isRecord } from "../util/shared-guards.js";
import { StudioClientError } from "@omega/studio-protocol/client";

/** One path segment: the URL parser drops an empty id, "." and "..", so the request would go to a parent route. */
function enc(value: string): string {
  if (value === "" || value === "." || value === "..") throw new StudioClientError(400, "invalid_request", 'An id in a request path must not be empty, "." or "..".');
  return encodeURIComponent(value);
}

/** The entry's UI list; an answer of another shape is an empty list. */
export async function loadEntryUi(api: StudioClient, entryId: string): Promise<StudioEntryUi> {
  return entryUiOf(await api.send<unknown>("GET", `/studio/v1/entries/${enc(entryId)}/ui`)) ?? { bundles: [], errors: [] };
}

/** The bundle file's JS text. */
export async function loadUiBundle(connection: Pick<StudioConnection, "fetchText">, entryId: string, file: string): Promise<string> {
  return connection.fetchText(`/studio/v1/entries/${enc(entryId)}/ui/${enc(file)}`);
}

/** A value as an entry's UI list (each bundle and error kept only in its declared shape), or undefined. */
export function entryUiOf(value: unknown): StudioEntryUi | undefined {
  if (!isRecord(value) || !Array.isArray(value.bundles) || !Array.isArray(value.errors)) return undefined;
  const bundles = (value.bundles as unknown[]).filter((item): item is StudioUiBundle => isRecord(item)
    && isText(item.name) && isText(item.file) && isText(item.hash) && isText(item.js) && (item.css === null || isText(item.css)));
  const errors = (value.errors as unknown[]).filter((item): item is StudioUiBuildError => isRecord(item)
    && isText(item.name) && isText(item.file) && typeof item.message === "string");
  return { bundles, errors };
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
