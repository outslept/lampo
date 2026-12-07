import { cursorAt, type Cursor } from "./cursor.js";
import { MissingPrerequisiteError } from "./errors.js";
import { applyOperation } from "./handlers.js";
import {
  createMapNode,
  LIST_HEAD,
  namespaceKey,
  type ElemId,
  type ListNode,
  type MapNode,
  type RegNode,
} from "./model.js";
import { fromWire, toWire, type JsonPrimitive, type Operation, type WireOperation } from "./op.js";
import {
  cmpTimestampStr,
  LamportClock,
  tsToString,
  type ReplicaID,
  type TimestampStr,
} from "./timestamp.js";
import { findMap, getListNodeAt, iterateLiveIds } from "./tree.js";

/**
 * Highest counter seen per replica.
 *
 * It describes a complete history only when the operations of every replica are
 * delivered in increasing order, because Lamport counters of one replica are not
 * contiguous. Use it with a transport that preserves per-sender order.
 */
export type StateVector = Record<ReplicaID, number>;

export type Snapshot = {
  version: number;
  replicaId: ReplicaID;
  clock: number;
  processedIds: TimestampStr[];
  stateVector: StateVector;
  ops: WireOperation[];
};

/** A remote operation that could not be applied. It is kept for inspection and never retried. */
export interface FailedOp {
  readonly op: Operation;
  readonly error: unknown;
}

type DebugComposite = {
  reg?: JsonPrimitive[];
  map?: DebugMap;
  list?: DebugList;
};
type DebugMap = Record<string, DebugComposite>;
type DebugList = Array<{ id: ElemId; value: DebugComposite }>;

function createVector(): StateVector {
  // No prototype: replica ids such as "constructor" or "__proto__" must be plain keys.
  const vector: StateVector = Object.create(null);
  return vector;
}

function seenUpTo(vector: StateVector, replica: ReplicaID): number {
  return Object.hasOwn(vector, replica) ? (vector[replica] ?? 0) : 0;
}

function sortedValues(reg: RegNode): JsonPrimitive[] {
  return [...reg.values].toSorted(([a], [b]) => cmpTimestampStr(a, b)).map(([, value]) => value);
}

export class JsonCrdtDocument {
  private readonly replicaId: ReplicaID;
  private readonly clock: LamportClock;
  private readonly processed = new Set<TimestampStr>();
  private readonly root: MapNode = createMapNode();
  private readonly pendingById = new Map<TimestampStr, Operation>();
  private readonly failedById = new Map<TimestampStr, FailedOp>();
  private readonly vector: StateVector = createVector();
  private readonly opLog: WireOperation[] = [];
  private logPruned = false;

  constructor(replicaId: ReplicaID, counterStart = 0) {
    this.replicaId = replicaId;
    this.clock = new LamportClock(replicaId, counterStart);
  }

  getReplicaId(): ReplicaID {
    return this.replicaId;
  }

  getClock(): LamportClock {
    return this.clock;
  }

  getProcessedIds(): ReadonlySet<TimestampStr> {
    return this.processed;
  }

  getStateVector(): StateVector {
    return { ...this.vector };
  }

  getPendingCount(): number {
    return this.pendingById.size;
  }

  /** Ids of operations waiting for a dependency or a prerequisite, in timestamp order. */
  getPendingIds(): TimestampStr[] {
    return [...this.pendingById.keys()].toSorted(cmpTimestampStr);
  }

  /** Remote operations that were rejected while draining the pending queue. */
  getFailedOps(): ReadonlyMap<TimestampStr, FailedOp> {
    return this.failedById;
  }

  /**
   * Applies a remote operation, or keeps it pending until its dependencies arrive.
   * @throws {TypeError} When the wire operation is malformed.
   */
  receiveWire(wire: WireOperation): void {
    this.apply(fromWire(wire));
  }

  /** Applies operations in order. An error stops the batch; earlier operations stay applied. */
  receiveWireBatch(wires: readonly WireOperation[]): void {
    for (const wire of wires) this.receiveWire(wire);
  }

  /** Operations the peer has not seen, in application order. The result must not be mutated. */
  exportDeltaSince(peer: StateVector): WireOperation[] {
    return this.opLog.filter((w) => w.id.c > seenUpTo(peer, w.id.p));
  }

  /**
   * @throws {Error} After {@link JsonCrdtDocument.pruneOpLog}: the pruned operations
   * cannot be replayed, so the snapshot would lose their effects.
   */
  toSnapshot(): Snapshot {
    if (this.logPruned) {
      throw new Error("cannot create a snapshot after pruneOpLog: pruned operations would be lost");
    }
    return {
      version: 1,
      replicaId: this.replicaId,
      clock: this.clock.current(),
      processedIds: [...this.processed],
      stateVector: this.getStateVector(),
      ops: this.opLog.slice(),
    };
  }

  /**
   * Restores a document by replaying the snapshot's operations. The clock is kept
   * only when `myReplicaId` is omitted or equals the snapshot's replica id.
   * @throws {Error} When the snapshot is unsupported or incomplete.
   */
  static fromSnapshot(snap: Snapshot, myReplicaId?: ReplicaID): JsonCrdtDocument {
    if (snap.version !== 1) throw new Error(`unsupported snapshot version ${snap.version}`);
    const replicaId = myReplicaId ?? snap.replicaId;
    const doc = new JsonCrdtDocument(replicaId, replicaId === snap.replicaId ? snap.clock : 0);
    for (const [p, c] of Object.entries(snap.stateVector)) doc.clock.observe({ c, p });
    doc.receiveWireBatch(snap.ops);
    if (doc.pendingById.size > 0 || doc.failedById.size > 0) {
      throw new Error("corrupt snapshot: some operations could not be applied");
    }
    for (const id of snap.processedIds) {
      if (!doc.processed.has(id)) throw new Error(`corrupt snapshot: operation ${id} is missing`);
    }
    return doc;
  }

  /**
   * Applies a remote operation. It stays pending while a dependency is unprocessed
   * or a list, element or predecessor it needs has not arrived.
   * @throws {Error} When the operation is invalid and can never be applied.
   */
  apply(op: Operation): void {
    const id = tsToString(op.id);
    if (this.processed.has(id) || this.pendingById.has(id)) return;
    if (!this.depsSatisfied(op)) {
      this.pendingById.set(id, op);
      return;
    }
    try {
      this.integrate(op);
    } catch (error) {
      if (error instanceof MissingPrerequisiteError) {
        this.pendingById.set(id, op);
        return;
      }
      throw error;
    }
    this.drainPending();
  }

  private depsSatisfied(op: Operation): boolean {
    for (const dep of op.deps) {
      if (!this.processed.has(dep)) return false;
    }
    return true;
  }

  /** Applies the operation and records it. Throws before changing anything if it cannot be applied. */
  private integrate(op: Operation): void {
    applyOperation(this.root, op);
    this.processed.add(tsToString(op.id));
    this.clock.observe(op.id);
    if (op.id.c > seenUpTo(this.vector, op.id.p)) this.vector[op.id.p] = op.id.c;
    this.opLog.push(toWire(op));
  }

  private drainPending(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [id, op] of [...this.pendingById]) {
        if (!this.depsSatisfied(op)) continue;
        try {
          this.integrate(op);
        } catch (error) {
          if (error instanceof MissingPrerequisiteError) continue;
          this.pendingById.delete(id);
          this.failedById.set(id, { op, error });
          continue;
        }
        this.pendingById.delete(id);
        progressed = true;
      }
    }
  }

  private commitLocal(op: Operation): Operation {
    for (const dep of op.deps) {
      if (!this.processed.has(dep)) throw new Error(`unknown dependency ${dep}`);
    }
    this.integrate(op);
    this.drainPending();
    return op;
  }

  applyLocalAssign(cursor: Cursor, value: JsonPrimitive): Operation {
    return this.applyLocalAssignPrimitive(cursor, value);
  }

  applyLocalAssignPrimitive(cursor: Cursor, value: JsonPrimitive): Operation {
    const deps = this.getMapKeyDeps(cursor.mapPath, cursor.key);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursor.mapPath, cursor.key),
      mut: { kind: "assign_primitive", value },
    });
  }

  applyLocalAssignEmptyMap(cursor: Cursor): Operation {
    const deps = this.getMapKeyDeps(cursor.mapPath, cursor.key);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursor.mapPath, cursor.key),
      mut: { kind: "assign_empty_map" },
    });
  }

  applyLocalAssignEmptyList(cursor: Cursor): Operation {
    const deps = this.getMapKeyDeps(cursor.mapPath, cursor.key);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursor.mapPath, cursor.key),
      mut: { kind: "assign_empty_list" },
    });
  }

  applyLocalInsertListPrimitiveAtHead(cursorToList: Cursor, value: JsonPrimitive): Operation {
    return this.applyLocalInsertListPrimitiveAfter(cursorToList, LIST_HEAD, value);
  }

  /** @throws {MissingPrerequisiteError} When the list or the predecessor does not exist. */
  applyLocalInsertListPrimitiveAfter(
    cursorToList: Cursor,
    afterElementId: typeof LIST_HEAD | ElemId,
    value: JsonPrimitive,
  ): Operation {
    const deps = new Set<TimestampStr>();
    if (afterElementId !== LIST_HEAD) deps.add(afterElementId);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "insert_list_primitive", after: afterElementId, value },
    });
  }

  applyLocalDeleteKey(cursor: Cursor): Operation {
    const deps = this.getMapKeyDeps(cursor.mapPath, cursor.key);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursor.mapPath, cursor.key),
      mut: { kind: "delete_key" },
    });
  }

  applyLocalDeleteListElement(cursorToList: Cursor, elementId: ElemId): Operation {
    const deps = this.getOuterListElemDeps(cursorToList, elementId);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "delete_list_element", elementId },
    });
  }

  applyLocalAssignElemPrimitive(
    cursorToList: Cursor,
    elementId: ElemId,
    value: JsonPrimitive,
  ): Operation {
    const deps = this.getOuterListElemDeps(cursorToList, elementId);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "assign_elem_primitive", elementId, value },
    });
  }

  applyLocalAssignElemEmptyMap(cursorToList: Cursor, elementId: ElemId): Operation {
    const deps = this.getOuterListElemDeps(cursorToList, elementId);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "assign_elem_empty_map", elementId },
    });
  }

  applyLocalAssignElemEmptyList(cursorToList: Cursor, elementId: ElemId): Operation {
    const deps = this.getOuterListElemDeps(cursorToList, elementId);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "assign_elem_empty_list", elementId },
    });
  }

  applyLocalAssignElemMapPrimitive(
    cursorToList: Cursor,
    elementId: ElemId,
    path: readonly string[],
    key: string,
    value: JsonPrimitive,
  ): Operation {
    const deps = this.getElemMapKeyDeps(cursorToList, elementId, path, key);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "assign_elem_map_primitive", elementId, path: [...path], key, value },
    });
  }

  applyLocalInsertElemListPrimitiveAtHead(
    cursorToList: Cursor,
    elementId: ElemId,
    value: JsonPrimitive,
  ): Operation {
    return this.applyLocalInsertElemListPrimitiveAfter(cursorToList, elementId, LIST_HEAD, value);
  }

  applyLocalInsertElemListPrimitiveAfter(
    cursorToList: Cursor,
    elementId: ElemId,
    afterChildId: typeof LIST_HEAD | ElemId,
    value: JsonPrimitive,
  ): Operation {
    const deps = new Set<TimestampStr>([elementId]);
    if (afterChildId !== LIST_HEAD) deps.add(afterChildId);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "insert_elem_list_primitive", elementId, after: afterChildId, value },
    });
  }

  applyLocalDeleteElemListElement(
    cursorToList: Cursor,
    elementId: ElemId,
    childElementId: ElemId,
  ): Operation {
    const deps = this.getInnerListElemDeps(cursorToList, elementId, childElementId);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "delete_elem_list_element", elementId, childElementId },
    });
  }

  applyLocalDeleteElemMapKey(
    cursorToList: Cursor,
    elementId: ElemId,
    path: readonly string[],
    key: string,
  ): Operation {
    const deps = this.getElemMapKeyDeps(cursorToList, elementId, path, key);
    return this.commitLocal({
      id: this.clock.tick(),
      deps,
      cursor: cursorAt(cursorToList.mapPath, cursorToList.key),
      mut: { kind: "delete_elem_map_key", elementId, path: [...path], key },
    });
  }

  private getMapKeyDeps(mapPath: readonly string[], key: string): Set<TimestampStr> {
    return new Set(findMap(this.root, mapPath)?.presence.get(key));
  }

  private getOuterListElemDeps(cursor: Cursor, elementId: ElemId): Set<TimestampStr> {
    return new Set(getListNodeAt(this.root, cursor.mapPath, cursor.key)?.presence.get(elementId));
  }

  private getInnerListElemDeps(
    cursor: Cursor,
    elementId: ElemId,
    childElementId: ElemId,
  ): Set<TimestampStr> {
    const outer = getListNodeAt(this.root, cursor.mapPath, cursor.key);
    return new Set(outer?.elements.get(elementId)?.list?.presence.get(childElementId));
  }

  private getElemMapKeyDeps(
    cursor: Cursor,
    elementId: ElemId,
    path: readonly string[],
    key: string,
  ): Set<TimestampStr> {
    const outer = getListNodeAt(this.root, cursor.mapPath, cursor.key);
    const map = outer?.elements.get(elementId)?.map;
    return new Set(map ? findMap(map, path)?.presence.get(key) : undefined);
  }

  /** Id of the live element at `index`, counting only elements that are not deleted. */
  listElementIdAt(mapPath: readonly string[], listKey: string, index: number): ElemId | undefined {
    const list = getListNodeAt(this.root, mapPath, listKey);
    if (!list || index < 0) return undefined;
    let position = 0;
    for (const id of iterateLiveIds(list)) {
      if (position === index) return id;
      position++;
    }
    return undefined;
  }

  listIndexOfElement(
    mapPath: readonly string[],
    listKey: string,
    elementId: ElemId,
  ): number | undefined {
    const list = getListNodeAt(this.root, mapPath, listKey);
    if (!list) return undefined;
    let position = 0;
    for (const id of iterateLiveIds(list)) {
      if (id === elementId) return position;
      position++;
    }
    return undefined;
  }

  /**
   * Drops operations covered by `gcVector` from the log, so they are no longer
   * exported as deltas. The document state is unchanged, but afterwards
   * {@link JsonCrdtDocument.toSnapshot} throws: the state cannot be rebuilt from a trimmed log.
   */
  pruneOpLog(gcVector: StateVector): void {
    let write = 0;
    for (const op of this.opLog) {
      if (op.id.c <= seenUpTo(gcVector, op.id.p)) continue;
      this.opLog[write++] = op;
    }
    if (write < this.opLog.length) this.logPruned = true;
    this.opLog.length = write;
  }

  debugView(): DebugMap {
    return this.debugMap(this.root);
  }

  private debugMap(node: MapNode): DebugMap {
    const out: DebugMap = Object.create(null);
    const keys = [...node.presence]
      .filter(([, presence]) => presence.size > 0)
      .map(([key]) => key)
      .toSorted();
    for (const key of keys) {
      const composite: DebugComposite = {};
      const reg = node.entries.get(namespaceKey("regT", key));
      if (reg?.kind === "reg") composite.reg = sortedValues(reg);
      const map = node.entries.get(namespaceKey("mapT", key));
      if (map?.kind === "map") composite.map = this.debugMap(map);
      const list = node.entries.get(namespaceKey("listT", key));
      if (list?.kind === "list") composite.list = this.debugList(list);
      if (Object.keys(composite).length > 0) out[key] = composite;
    }
    return out;
  }

  private debugList(list: ListNode): DebugList {
    const result: DebugList = [];
    for (const id of iterateLiveIds(list)) {
      const container = list.elements.get(id);
      const value: DebugComposite = {};
      if (container?.reg) value.reg = sortedValues(container.reg);
      if (container?.map) value.map = this.debugMap(container.map);
      if (container?.list) value.list = this.debugList(container.list);
      result.push({ id, value });
    }
    return result;
  }
}
