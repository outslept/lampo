import { describe, expect, it } from "vitest";
import { cursorAt, JsonCrdtDocument, tsToString, type Snapshot } from "../src/index.js";
import { sync } from "./helpers.js";

function populated(): { a: JsonCrdtDocument; b: JsonCrdtDocument } {
  const a = new JsonCrdtDocument("a");
  const b = new JsonCrdtDocument("b");
  const list = cursorAt([], "rows");

  a.applyLocalAssign(cursorAt(["user"], "name"), "Ada");
  a.applyLocalAssignEmptyList(list);
  const first = a.applyLocalInsertListPrimitiveAtHead(list, "one");
  sync(a, b);
  b.applyLocalAssign(cursorAt(["user"], "name"), "Bob");
  a.applyLocalAssignElemEmptyMap(list, tsToString(first.id));
  a.applyLocalAssignElemMapPrimitive(list, tsToString(first.id), [], "k", 1);
  b.applyLocalInsertListPrimitiveAfter(list, tsToString(first.id), "two");
  a.applyLocalAssign(cursorAt([], "gone"), true);
  a.applyLocalDeleteKey(cursorAt([], "gone"));
  sync(a, b);
  return { a, b };
}

describe("snapshots", () => {
  it("restores the full state and continues generating valid operations", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssign(cursorAt(["user"], "name"), "Ada");
    const restored = JsonCrdtDocument.fromSnapshot(doc.toSnapshot(), "b");
    expect(restored.debugView()).toEqual(doc.debugView());
    expect(restored.getStateVector()).toEqual({ a: 1 });
    expect(restored.getReplicaId()).toBe("b");

    restored.applyLocalAssign(cursorAt(["user"], "name"), "Grace");
    expect(restored.debugView()).toEqual({
      user: { map: { name: { reg: ["Grace"] } } },
    });
  });

  it("restores a document built from several replicas, lists and composite elements", () => {
    const { a } = populated();
    const restored = JsonCrdtDocument.fromSnapshot(a.toSnapshot(), "c");
    expect(restored.debugView()).toEqual(a.debugView());
    expect(restored.getStateVector()).toEqual(a.getStateVector());
    expect(restored.getPendingCount()).toBe(0);
  });

  it("survives a JSON roundtrip", () => {
    const { a } = populated();
    const snapshot = JSON.parse(JSON.stringify(a.toSnapshot())) as Snapshot;
    const restored = JsonCrdtDocument.fromSnapshot(snapshot, "c");
    expect(restored.debugView()).toEqual(a.debugView());
  });

  it("keeps the replica id and clock when restoring as the same replica", () => {
    const { a } = populated();
    const snapshot = a.toSnapshot();
    const restored = JsonCrdtDocument.fromSnapshot(snapshot);
    expect(restored.getReplicaId()).toBe("a");

    const op = restored.applyLocalAssign(cursorAt([], "later"), 1);
    expect(new Set(snapshot.processedIds).has(tsToString(op.id))).toBe(false);
  });

  it("lets a restored replica rejoin and converge", () => {
    const { a, b } = populated();
    const restored = JsonCrdtDocument.fromSnapshot(a.toSnapshot(), "c");
    restored.applyLocalAssign(cursorAt([], "from-c"), 1);
    b.applyLocalAssign(cursorAt([], "from-b"), 2);
    sync(restored, b);
    sync(restored, a);
    sync(a, b);
    expect(restored.debugView()).toEqual(a.debugView());
    expect(b.debugView()).toEqual(a.debugView());
  });

  it("rejects an unsupported version", () => {
    const { a } = populated();
    const snapshot = { ...a.toSnapshot(), version: 2 } as unknown as Snapshot;
    expect(() => JsonCrdtDocument.fromSnapshot(snapshot, "c")).toThrow();
  });

  it("rejects a snapshot whose log does not reproduce every processed id", () => {
    const { a } = populated();
    const snapshot = a.toSnapshot();
    const broken = { ...snapshot, ops: snapshot.ops.slice(1) } as Snapshot;
    expect(() => JsonCrdtDocument.fromSnapshot(broken, "c")).toThrow();
  });
});

describe("delta export and log pruning", () => {
  function threeWrites(): JsonCrdtDocument {
    const doc = new JsonCrdtDocument("a");
    const cur = cursorAt([], "k");
    doc.applyLocalAssign(cur, 1);
    doc.applyLocalAssign(cur, 2);
    doc.applyLocalAssign(cur, 3);
    return doc;
  }

  it("exports only what the peer has not seen", () => {
    const doc = threeWrites();
    const ids = (vector: Record<string, number>) =>
      doc.exportDeltaSince(vector).map((op) => tsToString(op.id));
    expect(ids({})).toEqual(["1:a", "2:a", "3:a"]);
    expect(ids({ a: 1 })).toEqual(["2:a", "3:a"]);
    expect(ids({ a: 3 })).toEqual([]);
  });

  it("drops covered operations from the log without touching the state", () => {
    const doc = threeWrites();
    doc.pruneOpLog({ a: 2 });
    expect(doc.exportDeltaSince({}).map((op) => tsToString(op.id))).toEqual(["3:a"]);
    expect(doc.debugView()).toEqual({ k: { reg: [3] } });
    expect(doc.getStateVector()).toEqual({ a: 3 });
  });

  it("refuses to take a snapshot once the log has been pruned", () => {
    const doc = threeWrites();
    doc.pruneOpLog({ a: 2 });
    expect(() => doc.toSnapshot()).toThrow();
  });

  it("keeps the replication state vector consistent after a sync", () => {
    const { a, b } = populated();
    expect(a.getStateVector()).toEqual(b.getStateVector());
    expect(a.exportDeltaSince(b.getStateVector())).toEqual([]);
  });
});
