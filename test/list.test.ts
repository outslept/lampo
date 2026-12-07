import { describe, expect, it } from "vitest";
import {
  cursorAt,
  JsonCrdtDocument,
  LIST_HEAD,
  MissingPrerequisiteError,
  toWire,
  tsToString,
} from "../src/index.js";
import { fresh, listValues, must, permutations, sync, wire } from "./helpers.js";

const items = cursorAt([], "items");

function listWith(doc: JsonCrdtDocument, values: readonly unknown[]): string[] {
  // Inserts the values one after another, so the list reads in the given order.
  const ids: string[] = [];
  let previous: string | undefined;
  for (const value of values) {
    const op =
      previous === undefined
        ? doc.applyLocalInsertListPrimitiveAtHead(items, value as never)
        : doc.applyLocalInsertListPrimitiveAfter(items, previous as never, value as never);
    previous = tsToString(op.id);
    ids.push(previous);
  }
  return ids;
}

describe("local list operations", () => {
  it("starts empty", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(items);
    expect(doc.debugView()["items"]?.list).toEqual([]);
  });

  it("puts head inserts first, newest in front", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(items);
    doc.applyLocalInsertListPrimitiveAtHead(items, "a");
    doc.applyLocalInsertListPrimitiveAtHead(items, "b");
    doc.applyLocalInsertListPrimitiveAtHead(items, "c");
    expect(listValues(doc, "items")).toEqual(["c", "b", "a"]);
  });

  it("inserts after a given element", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(items);
    listWith(doc, ["a", "b", "c"]);
    expect(listValues(doc, "items")).toEqual(["a", "b", "c"]);
  });

  it("inserts in the middle", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(items);
    const [first] = listWith(doc, ["a", "c"]);
    doc.applyLocalInsertListPrimitiveAfter(items, must(first) as never, "b");
    expect(listValues(doc, "items")).toEqual(["a", "b", "c"]);
  });

  it("maps between indexes and element ids", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(items);
    const ids = listWith(doc, ["a", "b", "c"]);
    for (const [index, id] of ids.entries()) {
      expect(doc.listElementIdAt([], "items", index)).toBe(id);
      expect(doc.listIndexOfElement([], "items", id as never)).toBe(index);
    }
    expect(doc.listElementIdAt([], "items", 3)).toBeUndefined();
    expect(doc.listIndexOfElement([], "items", "99:zz")).toBeUndefined();
  });

  it("supports lists under nested paths", () => {
    const doc = new JsonCrdtDocument("a");
    const cur = cursorAt(["data"], "xs");
    doc.applyLocalAssignEmptyList(cur);
    const op = doc.applyLocalInsertListPrimitiveAtHead(cur, 1);
    expect(doc.listElementIdAt(["data"], "xs", 0)).toBe(tsToString(op.id));
  });

  it("reports missing lists through the lookup helpers", () => {
    const doc = new JsonCrdtDocument("a");
    expect(doc.listElementIdAt([], "nope", 0)).toBeUndefined();
    expect(doc.listIndexOfElement([], "nope", "1:a")).toBeUndefined();
  });

  it("hides deleted elements and keeps them as insertion anchors", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(items);
    const [first] = listWith(doc, ["a", "b"]);
    doc.applyLocalDeleteListElement(items, must(first) as never);
    expect(listValues(doc, "items")).toEqual(["b"]);
    expect(doc.listIndexOfElement([], "items", must(first) as never)).toBeUndefined();

    doc.applyLocalInsertListPrimitiveAfter(items, must(first) as never, "c");
    expect(listValues(doc, "items")).toEqual(["c", "b"]);
  });
});

describe("local failures leave the document untouched", () => {
  it("rejects a head insert into a list that does not exist", () => {
    const doc = new JsonCrdtDocument("a");
    expect(() => doc.applyLocalInsertListPrimitiveAtHead(items, 1)).toThrow(
      MissingPrerequisiteError,
    );
    expect(doc.debugView()).toEqual({});
    expect(doc.getProcessedIds().size).toBe(0);
    expect(doc.getPendingCount()).toBe(0);
  });

  it("rejects an insert after an unknown element", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(items);
    expect(() => doc.applyLocalInsertListPrimitiveAfter(items, "99:zz", 1)).toThrow(
      /unknown dependency/,
    );
    expect(doc.debugView()["items"]?.list).toEqual([]);
    expect(doc.getPendingCount()).toBe(0);
  });
});

describe("replication", () => {
  it("converges on concurrent inserts after the same element", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    a.applyLocalAssignEmptyList(items);
    const first = a.applyLocalInsertListPrimitiveAtHead(items, "first");
    sync(a, b);
    a.applyLocalInsertListPrimitiveAfter(items, tsToString(first.id), "from-a");
    b.applyLocalInsertListPrimitiveAfter(items, tsToString(first.id), "from-b");
    sync(a, b);
    expect(a.debugView()).toEqual(b.debugView());
    expect(listValues(a, "items")).toHaveLength(3);
    expect(listValues(a, "items")[0]).toBe("first");
  });

  it("converges on concurrent head inserts", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    a.applyLocalAssignEmptyList(items);
    sync(a, b);
    a.applyLocalInsertListPrimitiveAtHead(items, "from-a");
    b.applyLocalInsertListPrimitiveAtHead(items, "from-b");
    sync(a, b);
    expect(listValues(a, "items")).toEqual(listValues(b, "items"));
    expect([...listValues(a, "items")].sort()).toEqual(["from-a", "from-b"]);
  });

  it("handles deletion on one side and an insert after the deleted element on the other", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    a.applyLocalAssignEmptyList(items);
    const first = a.applyLocalInsertListPrimitiveAtHead(items, "x");
    sync(a, b);
    const id = tsToString(first.id);
    a.applyLocalDeleteListElement(items, id);
    b.applyLocalInsertListPrimitiveAfter(items, id, "y");
    sync(a, b);
    expect(listValues(a, "items")).toEqual(["y"]);
    expect(listValues(b, "items")).toEqual(["y"]);
  });

  it("converges when both sides delete the same element", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    a.applyLocalAssignEmptyList(items);
    const first = a.applyLocalInsertListPrimitiveAtHead(items, "x");
    sync(a, b);
    a.applyLocalDeleteListElement(items, tsToString(first.id));
    b.applyLocalDeleteListElement(items, tsToString(first.id));
    sync(a, b);
    expect(listValues(a, "items")).toEqual([]);
    expect(a.debugView()).toEqual(b.debugView());
  });

  it("keeps the list key alive when an element is inserted concurrently with delete_key", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    a.applyLocalAssignEmptyList(items);
    sync(a, b);
    a.applyLocalDeleteKey(items);
    b.applyLocalInsertListPrimitiveAtHead(items, "kept");
    sync(a, b);
    expect(a.debugView()["items"]?.list).toHaveLength(1);
    expect(a.debugView()["items"]?.list?.[0]?.value).toEqual({ reg: ["kept"] });
    expect(b.debugView()).toEqual(a.debugView());
  });

  it("converges for every delivery order of a small list history", () => {
    const source = new JsonCrdtDocument("a");
    source.applyLocalAssignEmptyList(items);
    const first = source.applyLocalInsertListPrimitiveAtHead(items, "a");
    const second = source.applyLocalInsertListPrimitiveAfter(items, tsToString(first.id), "b");
    source.applyLocalDeleteListElement(items, tsToString(first.id));
    source.applyLocalInsertListPrimitiveAfter(items, tsToString(second.id), "c");
    const wires = source.exportDeltaSince({});

    for (const order of permutations(wires)) {
      const replica = fresh("z", order);
      expect(replica.getPendingCount()).toBe(0);
      expect(replica.debugView()).toEqual(source.debugView());
    }
  });
});

describe("remote operations with missing prerequisites", () => {
  it("keeps a list insert pending until the list exists, then applies it", () => {
    const doc = new JsonCrdtDocument("b");
    doc.receiveWire(
      wire(
        5,
        "a",
        { kind: "insert_list_primitive", after: LIST_HEAD, value: "x" },
        { cursor: items },
      ),
    );
    expect(doc.getPendingIds()).toEqual(["5:a"]);
    expect(doc.debugView()).toEqual({});

    doc.receiveWire(wire(1, "a", { kind: "assign_empty_list" }, { cursor: items }));
    expect(doc.getPendingCount()).toBe(0);
    expect(doc.debugView()["items"]?.list).toEqual([{ id: "5:a", value: { reg: ["x"] } }]);
  });

  it("keeps an insert pending until its predecessor exists", () => {
    const a = new JsonCrdtDocument("a");
    a.applyLocalAssignEmptyList(items);
    const first = a.applyLocalInsertListPrimitiveAtHead(items, "x");
    const second = a.applyLocalInsertListPrimitiveAfter(items, tsToString(first.id), "y");
    const [listWire, firstWire, secondWire] = [...a.exportDeltaSince({})];

    const b = new JsonCrdtDocument("b");
    b.receiveWire(must(secondWire));
    b.receiveWire(must(listWire));
    expect(b.getPendingIds()).toEqual([tsToString(second.id)]);
    b.receiveWire(must(firstWire));
    expect(b.getPendingCount()).toBe(0);
    expect(listValues(b, "items")).toEqual(["x", "y"]);
    expect(toWire(second).id).toEqual(second.id);
  });
});
