import { describe, expect, it, vi } from "vitest";
import {
  cursorAt,
  fromWire,
  JsonCrdtDocument,
  LIST_HEAD,
  toWire,
  tsToString,
} from "../src/index.js";
import { wire } from "./helpers.js";

describe("local operations", () => {
  it("assigns consecutive ids and records causal dependencies", () => {
    const doc = new JsonCrdtDocument("a");
    const cur = cursorAt([], "k");
    const first = doc.applyLocalAssign(cur, 1);
    const second = doc.applyLocalAssign(cur, 2);
    expect(first.id).toEqual({ c: 1, p: "a" });
    expect(second.id).toEqual({ c: 2, p: "a" });
    expect(second.deps).toContain(tsToString(first.id));
    expect(doc.getProcessedIds().has("1:a")).toBe(true);
    expect(doc.getProcessedIds().has("2:a")).toBe(true);
    expect(doc.getStateVector()).toEqual({ a: 2 });
  });

  it("continues the Lamport clock after observing a remote operation", () => {
    const doc = new JsonCrdtDocument("b");
    doc.receiveWire(
      wire(50, "a", { kind: "assign_primitive", value: 1 }, { cursor: cursorAt([], "x") }),
    );
    const op = doc.applyLocalAssign(cursorAt([], "y"), 2);
    expect(op.id).toEqual({ c: 51, p: "b" });
  });

  it("rejects an operation whose dependency is unknown", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyList(cursorAt([], "l"));
    expect(() => doc.applyLocalInsertListPrimitiveAfter(cursorAt([], "l"), "99:zz", 1)).toThrow(
      /unknown dependency/,
    );
    expect(doc.getPendingCount()).toBe(0);
  });

  it("exposes the replica id and returns copies of the state vector", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssign(cursorAt([], "k"), 1);
    expect(doc.getReplicaId()).toBe("a");
    const vector = doc.getStateVector();
    vector["a"] = 999;
    expect(doc.getStateVector()).toEqual({ a: 1 });
  });
});

describe("remote delivery", () => {
  it("buffers out-of-order operations and drains them once dependencies arrive", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    const cur = cursorAt([], "x");
    const op1 = toWire(a.applyLocalAssign(cur, 1));
    const op2 = toWire(a.applyLocalAssign(cur, 2));

    b.receiveWire(op2);
    expect(b.getPendingCount()).toBe(1);
    expect(b.getPendingIds()).toEqual(["2:a"]);
    expect(b.debugView()).toEqual({});
    expect(b.getStateVector()).toEqual({});

    b.receiveWire(op1);
    expect(b.getPendingCount()).toBe(0);
    expect(b.debugView()).toEqual({ x: { reg: [2] } });
    expect(b.getStateVector()).toEqual({ a: 2 });
  });

  it("drains a chain of three operations delivered in reverse", () => {
    const a = new JsonCrdtDocument("a");
    const cur = cursorAt([], "x");
    const wires = [1, 2, 3].map((value) => toWire(a.applyLocalAssign(cur, value)));
    const b = new JsonCrdtDocument("b");
    for (const op of [...wires].reverse()) {
      b.receiveWire(op);
    }
    expect(b.getPendingCount()).toBe(0);
    expect(b.debugView()).toEqual({ x: { reg: [3] } });
  });

  it("ignores duplicate deliveries", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    const op = toWire(a.applyLocalAssign(cursorAt([], "k"), 1));
    b.receiveWire(op);
    b.receiveWire(op);
    expect(b.getProcessedIds().size).toBe(1);
    expect(b.debugView()).toEqual({ k: { reg: [1] } });
  });

  it("ignores a duplicate of a pending operation", () => {
    const b = new JsonCrdtDocument("b");
    const pending = wire(2, "a", { kind: "assign_primitive", value: 1 }, { deps: ["1:a"] });
    b.receiveWire(pending);
    b.receiveWire(pending);
    expect(b.getPendingCount()).toBe(1);
  });

  it("accepts a parsed operation through apply()", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    const op = a.applyLocalAssign(cursorAt([], "k"), 1);
    b.apply(fromWire(toWire(op)));
    expect(b.debugView()).toEqual(a.debugView());
  });

  it("sorts pending ids numerically and releases them when the dependency arrives", () => {
    const doc = new JsonCrdtDocument("b");
    doc.receiveWire(
      wire(
        10,
        "a",
        { kind: "assign_primitive", value: 1 },
        { deps: ["99:z"], cursor: cursorAt([], "x") },
      ),
    );
    doc.receiveWire(
      wire(
        2,
        "a",
        { kind: "assign_primitive", value: 2 },
        { deps: ["99:z"], cursor: cursorAt([], "y") },
      ),
    );
    expect(doc.getPendingIds()).toEqual(["2:a", "10:a"]);

    doc.receiveWire(
      wire(99, "z", { kind: "assign_primitive", value: 3 }, { cursor: cursorAt([], "w") }),
    );
    expect(doc.getPendingCount()).toBe(0);
    expect(doc.getStateVector()).toEqual({ a: 10, z: 99 });
  });
});

describe("operations that cannot apply yet", () => {
  it("keeps them pending, does not unlock dependents, and applies them once the prerequisite arrives", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const doc = new JsonCrdtDocument("b");

    doc.receiveWire(
      wire(
        2,
        "a",
        { kind: "insert_list_primitive", after: LIST_HEAD, value: "bad" },
        { deps: ["1:a"], cursor: cursorAt([], "missingList") },
      ),
    );
    doc.receiveWire(
      wire(
        3,
        "a",
        { kind: "assign_primitive", value: "should-stay-pending" },
        { deps: ["2:a"], cursor: cursorAt([], "afterBad") },
      ),
    );
    doc.receiveWire(
      wire(1, "a", { kind: "assign_primitive", value: "ok" }, { cursor: cursorAt([], "ok") }),
    );

    expect(doc.getProcessedIds().has("1:a")).toBe(true);
    expect(doc.getProcessedIds().has("2:a")).toBe(false);
    expect(doc.getProcessedIds().has("3:a")).toBe(false);
    expect(doc.getPendingIds()).toEqual(["2:a", "3:a"]);
    expect(doc.getFailedOps().size).toBe(0);
    expect(doc.getStateVector()).toEqual({ a: 1 });
    expect(doc.debugView()).toEqual({ ok: { reg: ["ok"] } });

    doc.receiveWire(
      wire(4, "a", { kind: "assign_empty_list" }, { cursor: cursorAt([], "missingList") }),
    );

    expect(doc.getPendingCount()).toBe(0);
    expect(doc.getStateVector()).toEqual({ a: 4 });
    expect(doc.debugView()).toEqual({
      ok: { reg: ["ok"] },
      missingList: { list: [{ id: "2:a", value: { reg: ["bad"] } }] },
      afterBad: { reg: ["should-stay-pending"] },
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
