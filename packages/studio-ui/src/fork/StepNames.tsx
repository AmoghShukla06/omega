// The map's names for steps, for every place a fork, a version or a crumb names one: the entry's graph read
// (EntryView provides it), so "Fork: content changed at Draft reply" says what the map's card says ("Draft reply"),
// never the node's id ("draft") or its kind. A step the graph does not draw, or a surface outside an entry, falls back
// to the id in words (fork-name.ts stepWords).

import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";
import { stepWords } from "./fork-name.js";

const StepNamesContext = createContext<StudioGraphDocument | undefined>(undefined);

/**
 * A step's name as the map's card says it: its label, else its id in words; the id in words where the graph has no such
 * node, or a node read without a label or local id to name it by.
 */
export function mapStepName(graph: StudioGraphDocument | undefined, id: string): string {
  const node = graph?.nodes.find((item) => item.id === id);
  const named = node !== undefined && ((typeof node.label === "string" && node.label.trim() !== "") || typeof node.localId === "string");
  return named ? nodeName(node) : stepWords(id);
}

/** Gives the surfaces inside it the entry's graph to name steps by. */
export function StepNamesProvider({ graph, children }: { readonly graph: StudioGraphDocument | undefined; readonly children?: ReactNode }): ReactElement {
  return createElement(StepNamesContext.Provider, { value: graph }, children);
}

/** The function that names a step as the map does, from the nearest StepNamesProvider (the id in words outside one). */
export function useStepName(): (id: string) => string {
  const graph = useContext(StepNamesContext);
  return useMemo(() => (id: string) => mapStepName(graph, id), [graph]);
}

// The page's crumb (app/RunName.tsx) sits outside the entry's view: it hears here when the entry's view reads a graph,
// so it names steps by the map as soon as the map has its names.
let graphsRead = 0;
const graphListeners = new Set<() => void>();

/** The entry's view read a graph (EntryView, once it lands): every crumb naming steps reads it again. */
export function noteEntryGraph(): void {
  graphsRead += 1;
  for (const listener of graphListeners) listener();
}

/** A count that moves each time an entry's view reads a graph: a render keyed on it reads the kept graph again. */
export function useEntryGraphsRead(): number {
  return useSyncExternalStore(subscribeGraphs, () => graphsRead, () => graphsRead);
}

function subscribeGraphs(listener: () => void): () => void {
  graphListeners.add(listener);
  return () => { graphListeners.delete(listener); };
}
