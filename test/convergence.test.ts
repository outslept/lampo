import { describe, expect, it } from "vitest";
import { cursorAt, JsonCrdtDocument, MissingPrerequisiteError } from "../src/index.js";
import { fresh, mulberry32, must, shuffled, sync, syncAll } from "./helpers.js";

const PATHS: readonly (readonly string[])[] = [[], ["m"]];
const KEYS = ["a", "b"] as const;
const LIST = cursorAt([], "l");

function pick<T>(items: readonly T[], random: () => number): T {
  return must(items[Math.floor(random() * items.length)]);
}

/** Performs one random local edit; edits that need a list the replica has not seen yet are skipped. */
function randomStep(doc: JsonCrdtDocument, random: () => number, value: number): void {
  const roll = random();
  const index = Math.floor(random() * 3);
  try {
    if (roll < 0.3) {
      doc.applyLocalAssign(cursorAt(pick(PATHS, random), pick(KEYS, random)), value);
    } else if (roll < 0.4) {
      doc.applyLocalDeleteKey(cursorAt(pick(PATHS, random), pick(KEYS, random)));
    } else if (roll < 0.43) {
      doc.applyLocalDeleteKey(LIST);
    } else if (roll < 0.5) {
      doc.applyLocalAssignEmptyList(LIST);
    } else if (roll < 0.8) {
      const after = doc.listElementIdAt([], "l", index);
      if (after === undefined) {
        doc.applyLocalInsertListPrimitiveAtHead(LIST, value);
      } else {
        doc.applyLocalInsertListPrimitiveAfter(LIST, after, value);
      }
    } else {
      const target = doc.listElementIdAt([], "l", index);
      if (target === undefined) {
        return;
      }
      if (roll < 0.9) {
        doc.applyLocalDeleteListElement(LIST, target);
      } else {
        doc.applyLocalAssignElemPrimitive(LIST, target, value);
      }
    }
  } catch (error) {
    if (!(error instanceof MissingPrerequisiteError)) {
      throw error;
    }
  }
}

describe("randomized convergence", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "seed %i: replicas converge, and any delivery order yields the same state",
    (seed) => {
      const random = mulberry32(seed);
      const docs = ["a", "b", "c"].map((id) => new JsonCrdtDocument(id));

      for (let step = 1; step <= 60; step += 1) {
        randomStep(pick(docs, random), random, step);
        if (random() < 0.2) {
          const [left, right] = shuffled(docs, random);
          sync(must(left), must(right));
        }
      }
      syncAll(docs);

      const [a, b, c] = docs.map((doc) => must(doc));
      expect(must(b).debugView()).toEqual(must(a).debugView());
      expect(must(c).debugView()).toEqual(must(a).debugView());

      const history = must(a).exportDeltaSince({});
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const observer = fresh(`o${attempt}`, shuffled(history, random));
        expect(observer.getPendingCount()).toBe(0);
        expect(observer.debugView()).toEqual(must(a).debugView());

        observer.receiveWireBatch(shuffled(history, random));
        expect(observer.debugView()).toEqual(must(a).debugView());
      }
    },
  );
});
