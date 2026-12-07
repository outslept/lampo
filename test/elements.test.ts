import { describe, expect, it } from "vitest";
import { cursorAt, JsonCrdtDocument, tsToString } from "../src/index.js";
import { fresh, permutations, sync } from "./helpers.js";

const rows = cursorAt([], "rows");

describe("composite list elements", () => {
  it("supports nested maps and inner lists and clears across types", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(rows);
    const inserted = doc.applyLocalInsertListPrimitiveAtHead(rows, "init");
    const elemId = tsToString(inserted.id);

    doc.applyLocalAssignElemEmptyMap(rows, elemId);
    doc.applyLocalAssignElemMapPrimitive(rows, elemId, ["meta"], "tag", "v1");
    expect(doc.debugView()["rows"]?.list?.[0]?.value).toEqual({
      reg: [],
      map: { meta: { map: { tag: { reg: ["v1"] } } } },
    });

    doc.applyLocalAssignElemEmptyList(rows, elemId);
    const child = doc.applyLocalInsertElemListPrimitiveAtHead(rows, elemId, 42);
    const childId = tsToString(child.id);
    expect(doc.debugView()["rows"]?.list?.[0]?.value).toEqual({
      reg: [],
      map: {},
      list: [{ id: childId, value: { reg: [42] } }],
    });

    doc.applyLocalDeleteElemListElement(rows, elemId, childId);
    expect(doc.debugView()["rows"]?.list?.[0]?.value.list).toEqual([]);

    doc.applyLocalAssignElemMapPrimitive(rows, elemId, [], "temp", true);
    doc.applyLocalAssignElemPrimitive(rows, elemId, "plain");
    expect(doc.debugView()["rows"]?.list?.[0]?.value).toEqual({
      reg: ["plain"],
      map: {},
      list: [],
    });
  });
});

describe("interaction with key overwrites", () => {
  it("hides list elements when the list key is overwritten by a primitive", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(rows);
    const inserted = doc.applyLocalInsertListPrimitiveAtHead(rows, "x");
    doc.applyLocalAssign(rows, "overwritten");
    expect(doc.listElementIdAt([], "rows", 0)).toBeUndefined();
    expect(doc.listIndexOfElement([], "rows", tsToString(inserted.id))).toBeUndefined();
    expect(doc.debugView()["rows"]?.reg).toEqual(["overwritten"]);
  });

  it("lets an element edit win over a concurrent overwrite of the list key", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    a.applyLocalAssignEmptyList(rows);
    const inserted = a.applyLocalInsertListPrimitiveAtHead(rows, "x");
    sync(a, b);
    const elemId = tsToString(inserted.id);

    a.applyLocalAssign(rows, "overwritten");
    b.applyLocalAssignElemPrimitive(rows, elemId, "edited");
    sync(a, b);

    expect(a.debugView()).toEqual(b.debugView());
    expect(a.listElementIdAt([], "rows", 0)).toBe(elemId);
    expect(a.debugView()["rows"]?.list?.[0]?.value.reg).toEqual(["edited"]);
  });

  it("lets a nested map edit inside an element win over a concurrent delete_key", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    a.applyLocalAssignEmptyList(rows);
    const inserted = a.applyLocalInsertListPrimitiveAtHead(rows, "x");
    sync(a, b);
    const elemId = tsToString(inserted.id);

    a.applyLocalDeleteKey(rows);
    b.applyLocalAssignElemMapPrimitive(rows, elemId, [], "k", 1);
    sync(a, b);

    expect(a.debugView()).toEqual(b.debugView());
    expect(a.listElementIdAt([], "rows", 0)).toBe(elemId);
  });
});

describe("delivery order", () => {
  it("converges for every permutation of an element-editing history", () => {
    const source = new JsonCrdtDocument("a");
    source.applyLocalAssignEmptyList(rows);
    const inserted = source.applyLocalInsertListPrimitiveAtHead(rows, "init");
    const elemId = tsToString(inserted.id);
    source.applyLocalAssignElemEmptyMap(rows, elemId);
    source.applyLocalAssignElemMapPrimitive(rows, elemId, ["meta"], "tag", "v1");
    source.applyLocalAssignElemPrimitive(rows, elemId, "plain");
    const wires = source.exportDeltaSince({});
    expect(wires).toHaveLength(5);

    for (const order of permutations(wires)) {
      const replica = fresh("z", order);
      expect(replica.getPendingCount()).toBe(0);
      expect(replica.debugView()).toEqual(source.debugView());
    }
  });
});
