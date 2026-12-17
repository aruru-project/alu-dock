import {
  CatalogEffectUnknownError,
  type CatalogCommitPort,
  type CatalogInstanceRecord,
  type CatalogMutationContext,
  type CatalogProjection,
  CatalogWriteError,
  type InstanceCatalogMutationPort,
  MutationFaultedError,
  validateCatalogProjection,
  validateCatalogRecord,
} from "../core/catalog.js";

import type { RecoveredChildReceipt, WorkProgress } from "../core/work-progress.js";
import { catalogBranches } from "./catalog-family.js";
import type { MainIdentity, MainWorkAddresses } from "./work-messages.js";

export type CatalogHealth = "healthy" | "mutation_faulted" | "draining";

export interface CatalogFault {
  context: CatalogMutationContext;
  error: CatalogEffectUnknownError;
}

const IN_MEMORY_COMMIT_PORT: CatalogCommitPort = { commit: async () => {} };

export class CatalogTransactionCoordinator {
  private projection: CatalogProjection;
  private tail: Promise<void> = Promise.resolve();
  private healthValue: CatalogHealth = "healthy";
  private faultValue: CatalogFault | undefined;
  private initialized = false;
  private readonly faultListeners = new Set<(fault: CatalogFault) => void>();

  constructor(
    private readonly port: CatalogCommitPort = IN_MEMORY_COMMIT_PORT,
    lastHostEpoch = "host-epoch",
  ) {
    this.projection = { schemaVersion: 1, revision: 0, lastHostEpoch, instances: [] };
  }

  get health(): CatalogHealth { return this.healthValue; }
  get fault(): CatalogFault | undefined { return this.faultValue; }
  get revision(): number { return this.projection.revision; }

  current(): CatalogProjection {
    return structuredClone(this.projection);
  }

  initialize(projection: CatalogProjection): void {
    if (this.initialized || this.projection.revision !== 0 || this.projection.instances.length > 0 || this.healthValue !== "healthy") {
      throw new Error("Catalog coordinator is already initialized");
    }
    validateCatalogProjection(projection);
    this.projection = structuredClone(projection);
    this.initialized = true;
  }

  assertWritable(): void {
    if (this.healthValue !== "healthy") throw new MutationFaultedError();
  }

  onFault(listener: (fault: CatalogFault) => void): () => void {
    this.faultListeners.add(listener);
    if (this.faultValue) listener(this.faultValue);
    return () => this.faultListeners.delete(listener);
  }

  beginDraining(): void {
    if (this.healthValue === "mutation_faulted") this.healthValue = "draining";
  }

  forInstance(instanceId: string): InstanceCatalogMutationPort {
    return {
      assertWritable: () => this.assertWritable(),
      commit: (record, context) => {
        if (record.id !== instanceId) return Promise.reject(new Error("Instance catalog port identity mismatch"));
        return this.replace(record, { ...context, instanceId });
      },
      retire: async (context) => {
        const removed = await this.remove(instanceId, { ...context, instanceId }, (record) => {
          if (record.lifecycle !== "stopping") throw new Error("Only a stopping instance can retire from the catalog");
        });
        if (!removed) throw new Error(`Catalog instance is not committed: ${instanceId}`);
      },
    };
  }

  create(record: CatalogInstanceRecord, context: CatalogMutationContext): Promise<void> {
    return this.enqueue(record, { ...context, instanceId: record.id }, "create");
  }

  /** Publish the reopened parent and its verified receipts together. A child that was stopped
   * while the Worker was opening has already left the catalog and stays retired. */
  async reopen(record: CatalogInstanceRecord, operationId: string, receipts: readonly RecoveredChildReceipt[]): Promise<Map<string, WorkProgress>> {
    const received = new Map(receipts.map((receipt) => [receipt.id, receipt]));
    const corrected = new Map<string, WorkProgress>();
    await this.enqueue(record, { kind: "instance.reopen", effect: "rollback_contained", operationId, instanceId: record.id }, "replace", (records) => {
      if (received.size === 0) return;
      for (const child of records.values()) {
        if (child.parentId !== record.id || child.childGrant?.mainParent || child.lifecycle !== "host_lost" || !child.workProgress) continue;
        const receipt = received.get(child.mainIdentity?.child ?? child.id);
        if (!receipt) continue;
        const progress = { ...child.workProgress };
        for (const field of ["answered", "closed"] as const) {
          const through = receipt[field];
          if (through !== undefined && through > progress[field] && through < progress.next) progress[field] = through;
        }
        if (progress.answered === child.workProgress.answered && progress.closed === child.workProgress.closed) continue;
        records.set(child.id, { ...child, workProgress: progress });
        corrected.set(child.id, progress);
      }
    });
    return corrected;
  }

  remove(
    instanceId: string,
    context: CatalogMutationContext,
    assertEligible: (record: Readonly<CatalogInstanceRecord>) => void,
  ): Promise<CatalogInstanceRecord | undefined> {
    return this.enqueueRemoval(context, (records) => {
      const record = records.find((item) => item.id === instanceId);
      if (!record) return [];
      assertEligible(record);
      return [record];
    }).then((removed) => removed[0]);
  }

  /** Removing an unavailable parent retires its still-interrupted descendants in the same write. */
  removeWithInterruptedChildren(
    instanceId: string, context: CatalogMutationContext, assertEligible: (record: Readonly<CatalogInstanceRecord>) => void,
  ): Promise<CatalogInstanceRecord[]> {
    return this.enqueueRemoval(context, (records) => {
      const root = records.find((record) => record.id === instanceId);
      if (!root) return [];
      assertEligible(root);
      return catalogBranches([root], records.filter((record) => record.lifecycle === "host_lost"));
    });
  }

  removeWhere(
    context: CatalogMutationContext,
    predicate: (record: Readonly<CatalogInstanceRecord>) => boolean,
    limit: number,
  ): Promise<{ removed: CatalogInstanceRecord[]; hasMore: boolean }> {
    const boundedLimit = Math.max(1, Math.floor(limit));
    let hasMore = false;
    return this.enqueueRemoval(context, (records) => {
      const eligible = records.filter(predicate);
      hasMore = eligible.length > boundedLimit;
      return eligible.slice(0, boundedLimit);
    }).then((removed) => ({ removed, hasMore }));
  }

  private replace(record: CatalogInstanceRecord, context: CatalogMutationContext): Promise<void> {
    return this.enqueue(record, context, "replace");
  }

  /** Main can issue new addresses after an offline Stop. An address is not a
   * grant: only update the same, already linked local parent and child. */
  async updateMainAddresses(addresses: MainWorkAddresses) {
    const changed: { id: string; parentId: string; identity: MainIdentity }[] = [];
    await this.updateRecords({ kind: "child.identity", effect: "pre_effect" }, records => {
      for (const record of records.values()) {
        if (!record.parentId || !record.childGrant || record.childGrant.mainParent || !record.mainIdentity) continue;
        const localParent = records.get(record.parentId);
        const child = addresses.get(record.id), parent = addresses.get(record.parentId);
        if (!localParent || !child || !parent || child.creationOperationId !== record.creationOperationId
          || parent.creationOperationId !== localParent.creationOperationId) continue;
        if (record.mainIdentity.child === child.id && record.mainIdentity.parent === parent.id) continue;
        const identity = { child: child.id, parent: parent.id };
        records.set(record.id, { ...record, mainIdentity: identity });
        changed.push({ id: record.id, parentId: record.parentId, identity });
      }
      return changed.length > 0;
    });
    return changed;
  }

  private enqueue(record: CatalogInstanceRecord, context: CatalogMutationContext, mode: "create" | "replace",
    updateChildren?: (records: Map<string, CatalogInstanceRecord>) => void): Promise<void> {
    return this.updateRecords(context, records => {
      validateCatalogRecord(record);
      const previous = records.get(record.id);
      if (mode === "create" && previous) throw new Error(`Catalog instance already exists: ${record.id}`);
      if (mode === "replace" && !previous) {
        // Forget may retire a crashed child while its parent's acknowledgement of the
        // crash is still coming back. There is no remaining child whose progress to save.
        if (context.kind === "child.progress" && context.effect === "post_effect" && record.parentId !== undefined) return false;
        throw new Error(`Catalog instance is not committed: ${record.id}`);
      }
      // A late Worker checkpoint cannot change a grant or undo a new address.
      records.set(record.id, structuredClone({
        ...record,
        ...(previous?.childGrant ? { childGrant: previous.childGrant } : {}),
        ...(previous?.mainIdentity ? { mainIdentity: previous.mainIdentity } : {}),
      }));
      updateChildren?.(records);
      return true;
    });
  }

  private updateRecords(context: CatalogMutationContext, change: (records: Map<string, CatalogInstanceRecord>) => boolean): Promise<void> {
    const task = this.tail.then(async () => {
      if (this.healthValue !== "healthy") {
        if (context.effect === "post_effect") throw new CatalogEffectUnknownError(context, this.faultValue?.error);
        throw new MutationFaultedError();
      }
      try {
        const records = new Map(this.projection.instances.map((item) => [item.id, item]));
        if (!change(records)) return;
        const candidate: CatalogProjection = {
          schemaVersion: 1,
          revision: this.projection.revision + 1,
          lastHostEpoch: this.projection.lastHostEpoch,
          instances: [...records.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)),
        };
        validateCatalogProjection(candidate);
        const immutableCandidate = deepFreeze(structuredClone(candidate));
        const immutableContext = deepFreeze(structuredClone(context));
        await this.port.commit(immutableCandidate, immutableContext);
        this.projection = candidate;
      } catch (cause) {
        if (context.effect === "post_effect") {
          const error = new CatalogEffectUnknownError(context, cause);
          this.tripFault({ context: structuredClone(context), error });
          throw error;
        }
        throw new CatalogWriteError(context, cause);
      }
    });
    this.tail = task.catch(() => {});
    return task;
  }

  private enqueueRemoval(
    context: CatalogMutationContext,
    select: (records: ReadonlyArray<CatalogInstanceRecord>) => CatalogInstanceRecord[],
  ): Promise<CatalogInstanceRecord[]> {
    const task = this.tail.then(async () => {
      if (this.healthValue !== "healthy") {
        if (context.effect === "post_effect") throw new CatalogEffectUnknownError(context, this.faultValue?.error);
        throw new MutationFaultedError();
      }
      const selected = select(this.projection.instances);
      const ids = new Set(selected.map((record) => record.id));
      if (ids.size !== selected.length) throw new Error("Catalog removal selected duplicate instance IDs");
      for (const record of selected) validateCatalogRecord(record);
      if (selected.length === 0) return [];
      const candidate: CatalogProjection = {
        schemaVersion: 1,
        revision: this.projection.revision + 1,
        lastHostEpoch: this.projection.lastHostEpoch,
        instances: this.projection.instances.filter((record) => !ids.has(record.id)).map((record) => structuredClone(record)),
      };
      validateCatalogProjection(candidate);
      const immutableCandidate = deepFreeze(structuredClone(candidate));
      const immutableContext = deepFreeze(structuredClone(context));
      try {
        await this.port.commit(immutableCandidate, immutableContext);
      } catch (cause) {
        if (context.effect === "post_effect") {
          const error = new CatalogEffectUnknownError(context, cause);
          this.tripFault({ context: structuredClone(context), error });
          throw error;
        }
        throw new CatalogWriteError(context, cause);
      }
      this.projection = candidate;
      return selected.map((record) => structuredClone(record));
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  private tripFault(fault: CatalogFault): void {
    if (this.healthValue !== "healthy") return;
    this.healthValue = "mutation_faulted";
    this.faultValue = fault;
    for (const listener of this.faultListeners) {
      try { listener(fault); } catch { /* Fault notification cannot revive writes. */ }
    }
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
