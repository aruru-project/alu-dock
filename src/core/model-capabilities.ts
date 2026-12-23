import { isDeepStrictEqual } from "node:util";

import type { ModelCapabilityChange, ModelRef } from "../control/protocol.js";

export function modelKey(model: ModelRef): string {
  return `${model.provider}\u0000${model.id}`;
}

/** A replacement snapshot from Main, shared by all the Workers on one Host.
 * No credentials, conversation choices or Work state travel on this channel. */
export class ModelCapabilityFeed {
  private snapshot: readonly ModelCapabilityChange[] = [];
  private readonly listeners = new Set<() => void>();

  get current(): readonly ModelCapabilityChange[] { return this.snapshot; }

  replace(models: readonly ModelCapabilityChange[]): void {
    if (isDeepStrictEqual(this.snapshot, models)) return;
    this.snapshot = models;
    for (const listener of this.listeners) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
