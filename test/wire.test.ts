import { describe, expect, it } from "vitest";
import {
  cursorAt,
  fromWire,
  JsonCrdtDocument,
  MissingPrerequisiteError,
  toWire,
  tsToString,
  WIRE_VERSION,
  type Operation,
} from "../src/index.js";

function validWire(): Record<string, unknown> {
  return {
    version: WIRE_VERSION,
    id: { c: 1, p: "a" },
    deps: [],
    cursor: { mapPath: [], key: "k" },
    mut: { kind: "assign_primitive", value: 1 },
  };
}

describe("cursorAt", () => {
  it("copies the path", () => {
    const path = ["a", "b"];
    const cursor = cursorAt(path, "k");
    path.push("c");
    expect(cursor).toEqual({ mapPath: ["a", "b"], key: "k" });
  });
});

describe("fromWire validation", () => {
  it("accepts a valid operation", () => {
    expect(fromWire(validWire() as never)).toMatchObject({ id: { c: 1, p: "a" } });
  });

  it.each<[string, (w: Record<string, unknown>) => unknown]>([
    ["null", () => null],
    ["a number", () => 42],
    ["a string", () => "x"],
    ["a wrong version", (w) => ({ ...w, version: 2 })],
    ["a missing version", ({ version: _version, ...rest }) => rest],
    ["an unknown kind", (w) => ({ ...w, mut: { kind: "explode" } })],
    ["a missing mut", (w) => ({ ...w, mut: undefined })],
    ["a missing id", (w) => ({ ...w, id: undefined })],
    ["a negative counter", (w) => ({ ...w, id: { c: -1, p: "a" } })],
    ["a fractional counter", (w) => ({ ...w, id: { c: 1.5, p: "a" } })],
    ["a non-string replica", (w) => ({ ...w, id: { c: 1, p: 7 } })],
    ["non-array deps", (w) => ({ ...w, deps: "1:a" })],
    ["a malformed dep", (w) => ({ ...w, deps: ["nope"] })],
    ["a missing cursor", (w) => ({ ...w, cursor: undefined })],
    ["a non-string cursor key", (w) => ({ ...w, cursor: { mapPath: [], key: 5 } })],
    ["a non-array mapPath", (w) => ({ ...w, cursor: { mapPath: "a", key: "k" } })],
    ["a non-string path segment", (w) => ({ ...w, cursor: { mapPath: [1], key: "k" } })],
    ["NaN", (w) => ({ ...w, mut: { kind: "assign_primitive", value: Number.NaN } })],
    [
      "Infinity",
      (w) => ({ ...w, mut: { kind: "assign_primitive", value: Number.POSITIVE_INFINITY } }),
    ],
  ])("rejects %s", (_name, mutate) => {
    expect(() => fromWire(mutate(validWire()) as never)).toThrow(TypeError);
    expect(() => fromWire(mutate(validWire()) as never)).toThrow(/invalid wire operation/);
  });

  it("is enforced by receiveWire, which leaves the document untouched", () => {
    const doc = new JsonCrdtDocument("b");
    expect(() => doc.receiveWire({ ...validWire(), version: 99 } as never)).toThrow(TypeError);
    expect(doc.getProcessedIds().size).toBe(0);
    expect(doc.getPendingCount()).toBe(0);
    expect(doc.debugView()).toEqual({});
  });
});

describe("primitive values", () => {
  it.each([null, true, false, 0, -1.5, "", "text"])("roundtrips %j", (value) => {
    const doc = new JsonCrdtDocument("a");
    const op = doc.applyLocalAssign(cursorAt([], "k"), value);
    expect(fromWire(toWire(op))).toEqual(op);
    const other = new JsonCrdtDocument("b");
    other.receiveWire(toWire(op));
    expect(other.debugView()).toEqual({ k: { reg: [value] } });
  });
});

describe("toWire / fromWire", () => {
  it("does not share id, deps or cursor with the operation", () => {
    const doc = new JsonCrdtDocument("a");
    const cursor = cursorAt([], "k");
    doc.applyLocalAssign(cursor, 1);
    const op = doc.applyLocalAssign(cursor, 2);
    const wire = toWire(op);

    expect(wire).toMatchObject({ version: WIRE_VERSION, id: op.id });
    expect(wire.deps).toEqual([...op.deps]);
    expect(wire.id).not.toBe(op.id);
    expect(wire.cursor).not.toBe(op.cursor);

    const depsBefore = [...op.deps];
    const pathBefore = [...op.cursor.mapPath];
    (wire.deps as string[]).push("99:zz");
    (wire.cursor.mapPath as string[]).push("tampered");
    expect([...op.deps]).toEqual(depsBefore);
    expect([...op.cursor.mapPath]).toEqual(pathBefore);
  });

  it("roundtrips every operation kind, through JSON as well, and replays to the same state", () => {
    const doc = new JsonCrdtDocument("a");
    const ops: Operation[] = [];
    const list = cursorAt([], "list");

    ops.push(doc.applyLocalAssign(cursorAt(["m"], "k"), "v"));
    ops.push(doc.applyLocalAssignEmptyMap(cursorAt([], "map")));
    ops.push(doc.applyLocalAssignEmptyList(list));
    const inserted = doc.applyLocalInsertListPrimitiveAtHead(list, 1);
    ops.push(inserted);
    const elemId = tsToString(inserted.id);
    ops.push(doc.applyLocalAssignElemPrimitive(list, elemId, "p"));
    ops.push(doc.applyLocalAssignElemEmptyMap(list, elemId));
    ops.push(doc.applyLocalAssignElemMapPrimitive(list, elemId, ["x"], "y", 1));
    ops.push(doc.applyLocalAssignElemEmptyList(list, elemId));
    const child = doc.applyLocalInsertElemListPrimitiveAtHead(list, elemId, 2);
    ops.push(child);
    ops.push(doc.applyLocalDeleteElemListElement(list, elemId, tsToString(child.id)));
    ops.push(doc.applyLocalDeleteListElement(list, elemId));
    ops.push(doc.applyLocalDeleteKey(cursorAt(["m"], "k")));

    expect(new Set(ops.map((op) => op.mut.kind))).toEqual(
      new Set([
        "assign_primitive",
        "assign_empty_map",
        "assign_empty_list",
        "insert_list_primitive",
        "assign_elem_primitive",
        "assign_elem_empty_map",
        "assign_elem_map_primitive",
        "assign_elem_empty_list",
        "insert_elem_list_primitive",
        "delete_elem_list_element",
        "delete_list_element",
        "delete_key",
      ]),
    );

    for (const op of ops) {
      expect(fromWire(toWire(op))).toEqual(op);
      expect(fromWire(JSON.parse(JSON.stringify(toWire(op))))).toEqual(op);
    }

    const replica = new JsonCrdtDocument("z");
    for (const op of ops) {
      replica.receiveWire(JSON.parse(JSON.stringify(toWire(op))));
    }
    expect(replica.getPendingCount()).toBe(0);
    expect(replica.debugView()).toEqual(doc.debugView());
  });
});

describe("MissingPrerequisiteError", () => {
  it("is an Error with a stable name", () => {
    const doc = new JsonCrdtDocument("a");
    try {
      doc.applyLocalInsertListPrimitiveAtHead(cursorAt([], "nope"), 1);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MissingPrerequisiteError);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe("MissingPrerequisiteError");
    }
  });
});
