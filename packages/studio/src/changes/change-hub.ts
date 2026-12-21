// The project's change hub: one concern. While any change stream is open it notices every change to a run's status,
// a thread or what waits for a person, whoever made it, reads the project again, and tells each stream what changed
// as one numbered change. It notices a change three ways: at once when an attempt starts or ends in this server or an
// interrupt changes; within POLL_MS from a cheap signature of the store's rows (a Continue, a cancel, a thread or a
// run another omega dev on the same store wrote); and a run whose owner process died is marked interrupted within
// RECOVER_MS, its tool calls that nobody can answer any more withdrawn. Reads of the project never overlap; one asked
// for while another runs follows it.

import { createId } from "@omega/core";
import {
  diffStudioProjectState, STUDIO_CHANGE_DELTA, studioChangeSnapshot, type StudioChangeDelta, type StudioChangeSnapshot, type StudioInterrupt,
  type StudioProjectState
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readStudioProjectState, settledInterrupt, studioChangeSignature } from "./project-state.js";

export const CHANGE_POLL_MS = 100;
export const CHANGE_RECOVER_MS = 1_000;

export interface StudioChangeSources {
  read(): Promise<StudioProjectState>;
  signature(): string | Promise<string>;
  settled(id: string): StudioInterrupt | undefined | Promise<StudioInterrupt | undefined>;
  /** Marks runs whose owner is gone as interrupted and withdraws their tool calls (the signature then moves). */
  recover(): void | Promise<void>;
  /** Starts the immediate wakes and the interrupt sync; returns their stop. */
  watch(wake: () => void): () => void;
}

export type StudioChangeListener = (delta: StudioChangeDelta) => void;

export interface StudioChangeSubscription {
  /** The project as of `snapshot.seq`: changes after it follow through the listener. */
  readonly snapshot: StudioChangeSnapshot;
  close(): void;
}

export class StudioChangeHub {
  /** This hub's numbering: a new server (or a reopened store) is another epoch. */
  readonly epoch = createId("changes");
  private seq = 0;
  private current: StudioProjectState | undefined;
  private readonly listeners = new Set<StudioChangeListener>();
  private reading: Promise<void> | undefined;
  private again = false;
  private signature: string | undefined;
  private stopTimers: (() => void) | undefined;

  constructor(private readonly sources: StudioChangeSources, private readonly pollMs = CHANGE_POLL_MS, private readonly recoverMs = CHANGE_RECOVER_MS) {}

  /** Listens from now on, and reads the project afresh for the snapshot this listener starts from. */
  async open(listener: StudioChangeListener): Promise<StudioChangeSubscription> {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
    try {
      await this.refresh();
      if (this.current === undefined) throw new Error("Studio could not read the project for its change stream");
      return { snapshot: studioChangeSnapshot(this.current, this.epoch, this.seq), close };
    } catch (error) { close(); throw error; }
  }

  /** Reads the project again soon (a change may have happened). */
  wake(): void { void this.refresh().catch(() => undefined); }

  /** Resolves once a read that began after this call has finished. */
  private refresh(): Promise<void> {
    if (this.reading !== undefined) {
      this.again = true;
      return this.reading.then(() => this.reading ?? Promise.resolve());
    }
    this.reading = (async () => {
      try {
        do {
          this.again = false;
          this.signature = await this.sources.signature();
          let next: StudioProjectState;
          // A read that failed is tried again at the next poll, whether or not the store moved meanwhile.
          try { next = await this.sources.read(); } catch (error) { this.signature = undefined; throw error; }
          await this.publish(next);
        } while (this.again && this.listeners.size > 0);
      } finally { this.reading = undefined; }
    })();
    return this.reading;
  }

  private async publish(next: StudioProjectState): Promise<void> {
    const before = this.current;
    if (before === undefined) {
      if (this.listeners.size > 0) this.current = next;
      return;
    }
    const removedIds = Object.keys(before.interrupts).filter((id) => !Object.hasOwn(next.interrupts, id));
    const settledById = new Map<string, StudioInterrupt | undefined>();
    if (removedIds.length > 0) {
      try {
        const entries = await Promise.all(removedIds.map(async (id) => [id, await this.sources.settled(id)] as const));
        for (const [id, interrupt] of entries) settledById.set(id, interrupt);
      } catch (error) {
        this.signature = undefined;
        throw error;
      }
    }
    if (this.listeners.size === 0) return;
    this.current = next;
    const body = diffStudioProjectState(before, next, (id) => settledById.get(id));
    if (body === undefined) return;
    this.seq += 1;
    const delta: StudioChangeDelta = { kind: STUDIO_CHANGE_DELTA, epoch: this.epoch, seq: this.seq, ...body };
    for (const listener of [...this.listeners]) listener(delta);
  }

  private start(): void {
    const stopWatching = this.sources.watch(() => this.wake());
    const poll = setInterval(async () => {
      let now: string;
      try { now = await this.sources.signature(); } catch { return; }
      if (now !== this.signature) this.wake();
    }, this.pollMs);
    const recover = setInterval(async () => { try { await this.sources.recover(); } catch { /* the next tick tries again */ } }, this.recoverMs);
    poll.unref();
    recover.unref();
    this.stopTimers = () => { clearInterval(poll); clearInterval(recover); stopWatching(); };
  }

  private stop(): void {
    this.stopTimers?.();
    this.stopTimers = undefined;
    // Nothing listens: the next listener starts from a fresh read.
    this.current = undefined;
    this.signature = undefined;
  }
}

const hubs = new WeakMap<StudioServerState, StudioChangeHub>();

/** The server's one change hub (a reload swaps the project into the same state object, so it keeps its hub). */
export function studioChangeHub(state: StudioServerState): StudioChangeHub {
  let hub = hubs.get(state);
  if (hub === undefined) { hub = new StudioChangeHub(serverSources(state)); hubs.set(state, hub); }
  return hub;
}

function serverSources(state: StudioServerState): StudioChangeSources {
  return {
    read: () => readStudioProjectState(state),
    signature: () => studioChangeSignature(state),
    settled: (id) => settledInterrupt(state, id),
    recover: () => state.controls.recover(),
    watch: (wake) => {
      // The interrupt rows of runs that pause or ask are made as the rows are synced: keep syncing while this listens.
      const stops = [state.controls.watch(), state.controls.interrupts.subscribe(() => wake()), state.reads.registry.onTouch(() => wake())];
      return () => { for (const stop of stops) stop(); };
    }
  };
}
