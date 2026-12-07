import {
  cursorAt,
  JsonCrdtDocument,
  WIRE_VERSION,
  type Cursor,
  type TimestampStr,
  type WireOperation,
} from "../src/index.js";

/** Exchanges missing operations between two documents in both directions. */
export function sync(a: JsonCrdtDocument, b: JsonCrdtDocument): void {
  const aToB = a.exportDeltaSince(b.getStateVector());
  const bToA = b.exportDeltaSince(a.getStateVector());
  b.receiveWireBatch(aToB);
  a.receiveWireBatch(bToA);
}

/** Makes every pair of documents converge (two rounds cover any topology). */
export function syncAll(docs: readonly JsonCrdtDocument[]): void {
  for (let round = 0; round < 2; round += 1) {
    for (const [index, left] of docs.entries()) {
      for (const right of docs.slice(index + 1)) {
        sync(left, right);
      }
    }
  }
}

export function must<T>(value: T | null | undefined, message = "expected a value"): T {
  if (value === undefined || value === null) {
    throw new Error(message);
  }
  return value;
}

/** Deterministic PRNG so that failing seeds are reproducible. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const left = must(result[i]);
    result[i] = must(result[j]);
    result[j] = left;
  }
  return result;
}

export function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) {
    return [[...items]];
  }
  const result: T[][] = [];
  for (const [index, item] of items.entries()) {
    const rest = [...items.slice(0, index), ...items.slice(index + 1)];
    for (const tail of permutations(rest)) {
      result.push([item, ...tail]);
    }
  }
  return result;
}

/** Builds a wire operation by hand, for out-of-order and malformed-input scenarios. */
export function wire(
  counter: number,
  replica: string,
  mut: WireOperation["mut"],
  options: { readonly deps?: readonly TimestampStr[]; readonly cursor?: Cursor } = {},
): WireOperation {
  return {
    version: WIRE_VERSION,
    id: { c: counter, p: replica },
    deps: [...(options.deps ?? [])],
    cursor: options.cursor ?? cursorAt([], "k"),
    mut,
  };
}

/** Creates a fresh document and feeds it the given operations in the given order. */
export function fresh(replicaId: string, wires: readonly WireOperation[]): JsonCrdtDocument {
  const doc = new JsonCrdtDocument(replicaId);
  doc.receiveWireBatch(wires);
  return doc;
}

/** First register value of every live list element, in list order. */
export function listValues(doc: JsonCrdtDocument, key: string): unknown[] {
  const list = doc.debugView()[key]?.list;
  return (list ?? []).map((entry) => entry.value.reg?.[0]);
}
