import { describe, expect, it } from "vitest";
import { cursorAt, JsonCrdtDocument } from "../src/index.js";
import { sync } from "./helpers.js";

describe("local writes", () => {
  it("builds nested maps from the cursor path", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssign(cursorAt(["a", "b"], "c"), 1);
    expect(doc.debugView()).toEqual({
      a: { map: { b: { map: { c: { reg: [1] } } } } },
    });
  });

  it("overwrites a register causally", () => {
    const doc = new JsonCrdtDocument("a");
    const cur = cursorAt([], "k");
    doc.applyLocalAssign(cur, 1);
    doc.applyLocalAssign(cur, 2);
    expect(doc.debugView()).toEqual({ k: { reg: [2] } });
  });

  it("hides a deleted key and lets it be assigned again", () => {
    const doc = new JsonCrdtDocument("a");
    const cur = cursorAt([], "k");
    doc.applyLocalAssign(cur, 1);
    doc.applyLocalDeleteKey(cur);
    expect(doc.debugView()).toEqual({});
    doc.applyLocalAssign(cur, 2);
    expect(doc.debugView()).toEqual({ k: { reg: [2] } });
  });

  it("creates an empty map", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssignEmptyMap(cursorAt([], "k"));
    expect(doc.debugView()["k"]?.map).toEqual({});
  });

  it("drops nested children when a map is overwritten by a primitive", () => {
    const doc = new JsonCrdtDocument("a");
    doc.applyLocalAssign(cursorAt(["m"], "x"), 1);
    doc.applyLocalAssign(cursorAt([], "m"), "flat");
    const view = doc.debugView()["m"];
    expect(view?.reg).toEqual(["flat"]);
    expect(view?.map).toEqual({});
  });
});

describe("MV-register", () => {
  it("keeps concurrent assignments and clears them on a causal overwrite", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    const cur = cursorAt(["profile"], "name");
    a.applyLocalAssign(cur, "Alice");
    b.applyLocalAssign(cur, "Bob");
    sync(a, b);
    expect(a.debugView()).toEqual({
      profile: { map: { name: { reg: ["Alice", "Bob"] } } },
    });
    expect(b.debugView()).toEqual(a.debugView());

    a.applyLocalAssign(cur, "Merged");
    sync(a, b);
    expect(b.debugView()).toEqual({
      profile: { map: { name: { reg: ["Merged"] } } },
    });
    expect(a.debugView()).toEqual(b.debugView());
  });

  it("keeps three concurrent values on every replica", () => {
    const docs = ["a", "b", "c"].map((id) => new JsonCrdtDocument(id));
    const cur = cursorAt([], "k");
    for (const doc of docs) {
      doc.applyLocalAssign(cur, `from-${doc.getReplicaId()}`);
    }
    for (const left of docs) {
      for (const right of docs) {
        sync(left, right);
      }
    }
    for (const doc of docs) {
      expect([...(doc.debugView()["k"]?.reg ?? [])].sort()).toEqual(["from-a", "from-b", "from-c"]);
    }
  });
});

describe("add-wins semantics", () => {
  it("keeps a concurrent assignment when the other side deletes the key", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    const cur = cursorAt([], "key");
    a.applyLocalAssign(cur, "v1");
    sync(a, b);
    a.applyLocalDeleteKey(cur);
    b.applyLocalAssign(cur, "v2");
    sync(a, b);
    expect(a.debugView()).toEqual({ key: { reg: ["v2"] } });
    expect(b.debugView()).toEqual(a.debugView());
  });

  it("removes the key when both sides delete it", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    const cur = cursorAt([], "key");
    a.applyLocalAssign(cur, "v1");
    sync(a, b);
    a.applyLocalDeleteKey(cur);
    b.applyLocalDeleteKey(cur);
    sync(a, b);
    expect(a.debugView()).toEqual({});
    expect(b.debugView()).toEqual({});
  });

  it("keeps a parent map alive when a child is written concurrently with the parent's deletion", () => {
    const a = new JsonCrdtDocument("a");
    const b = new JsonCrdtDocument("b");
    a.applyLocalAssign(cursorAt(["a"], "b"), 1);
    sync(a, b);
    a.applyLocalDeleteKey(cursorAt([], "a"));
    b.applyLocalAssign(cursorAt(["a"], "b"), 2);
    sync(a, b);
    expect(a.debugView()).toEqual({ a: { map: { b: { reg: [2] } } } });
    expect(b.debugView()).toEqual(a.debugView());
  });
});
