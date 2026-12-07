# lampo

Operation-based JSON CRDT for TypeScript: add-wins maps, RGA lists and multi-value registers, ordered by Lamport timestamps. Zero dependencies.

Replicas edit their own copy freely, exchange operations in any order, and end up in the same state.

## Quick start

```ts
import { cursorAt, JsonCrdtDocument } from "lampo";

const a = new JsonCrdtDocument("replica-a");
const b = new JsonCrdtDocument("replica-b");
const name = cursorAt(["user"], "name");

// Concurrent edits.
a.applyLocalAssign(name, "ada");
b.applyLocalAssign(name, "grace");

// Exchange everything the other side has not seen yet.
b.receiveWireBatch(a.exportDeltaSince(b.getStateVector()));
a.receiveWireBatch(b.exportDeltaSince(a.getStateVector()));

// A multi-value register keeps both concurrent writes.
console.log(a.debugView());
// { user: { map: { name: { reg: ["ada", "grace"] } } } }

// A write that has seen both values replaces them.
a.applyLocalAssign(name, "merged");
b.receiveWireBatch(a.exportDeltaSince(b.getStateVector()));
console.log(b.debugView());
// { user: { map: { name: { reg: ["merged"] } } } }
```

Replica ids must be unique across all replicas that ever edit the same document. Reusing an id on two live replicas breaks convergence.

## Data model

A document is a tree rooted at a map. Every operation targets a **cursor**: a path of map keys plus the key being written.

```ts
const cursor = cursorAt(["settings", "theme"], "mode"); // settings.theme.mode
```

| Type | Behavior |
| --- | --- |
| Map | Keys are added and removed causally. A concurrent write to a key survives a delete of that key (add-wins). |
| Register | Multi-value. Concurrent primitive writes are all kept. A write replaces exactly the values its author had seen. |
| List | RGA. Concurrent inserts converge to the same order. Deleted elements stay as invisible anchors. |

Primitive values are `string`, `number` (finite), `boolean` and `null`.

### Add-wins

Deleting a key removes only what the deleting replica had seen. Anything written concurrently survives. This includes edits inside a list: inserting, editing or deleting an element keeps the list's key alive against a concurrent `delete_key`.

### Lists

```ts
import { cursorAt, JsonCrdtDocument, tsToString } from "lampo";

const doc = new JsonCrdtDocument("a");
const items = cursorAt([], "items");

doc.applyLocalAssignEmptyList(items);
const first = doc.applyLocalInsertListPrimitiveAtHead(items, "one");
doc.applyLocalInsertListPrimitiveAfter(items, tsToString(first.id), "two");

doc.listElementIdAt([], "items", 1); // id of "two"
doc.listIndexOfElement([], "items", tsToString(first.id)); // 0
```

Elements are addressed by id, not by index, so concurrent edits never shift each other's targets. Use `listElementIdAt` to turn an index into an id and `listIndexOfElement` for the reverse. Both skip deleted elements.

### Nested list elements

An element can hold a primitive, a nested map, an inner list, or several at once. Writing one kind removes what the author had seen of the others. Dedicated `applyLocalAssignElem*`, `applyLocalInsertElem*` and `applyLocalDeleteElem*` methods address the contents of an element by list cursor and element id.

## Replication

Every local method returns the `Operation` it created. Convert it with `toWire` to send it elsewhere, and validate incoming data with `fromWire`.

```ts
import { fromWire, toWire } from "lampo";

const op = a.applyLocalAssign(name, "ada");
const json = JSON.stringify(toWire(op)); // plain JSON, safe to send

b.receiveWire(JSON.parse(json)); // validates, then applies
b.apply(fromWire(JSON.parse(json))); // same thing, in two steps
```

For whole-document sync use state vectors:

```ts
const delta = a.exportDeltaSince(b.getStateVector()); // WireOperation[]
b.receiveWireBatch(delta);
```

`getStateVector()` returns a copy: the highest counter integrated per replica.

### Causal delivery

Operations may arrive in any order and more than once.

- An operation whose `deps` have not all arrived waits in a pending buffer and applies when they do.
- An operation that needs a list, element or predecessor that has not arrived yet also waits.
- Duplicates are ignored.

```ts
doc.getPendingCount();
doc.getPendingIds(); // sorted by counter, then replica id
doc.getFailedOps(); // Map of operations that failed for any other reason
```

Pending operations are never dropped silently and nothing is logged to the console.

## Snapshots

```ts
const snapshot = doc.toSnapshot(); // plain JSON-serializable object
const restored = JsonCrdtDocument.fromSnapshot(snapshot, "replica-c");
```

A snapshot stores the operation log, so a restored replica continues exactly where the original stopped.

- Without the second argument the original replica id and clock are kept.
- With a different id the restored document becomes a new replica.
- `fromSnapshot` throws if the snapshot version is unsupported or the log does not reproduce every processed id.

## Pruning the operation log

```ts
// Everything up to this vector has been seen by every replica.
doc.pruneOpLog({ a: 10, b: 8 });
```

`pruneOpLog` discards logged operations covered by the vector, which bounds memory and delta size. It does not change the visible state.

Pruning has consequences:

- `toSnapshot()` throws afterwards, because a snapshot is rebuilt by replaying the log.
- A pruned log cannot bring a brand-new replica up to date. Bootstrap new replicas from a snapshot taken before pruning, or from another replica that has not pruned.
- Only prune up to a vector that every replica has already received.

## Reading state

`debugView()` returns the current state as plain objects (null-prototype, so keys like `__proto__` are ordinary data):

```ts
{
  user: { map: { name: { reg: ["merged"] } } },
  items: { list: [{ id: "2:a", value: { reg: ["one"] } }] },
}
```

It is meant for tests and debugging. Its shape is not a stable API, and a key may carry `reg`, `map` and `list` at the same time after concurrent writes of different types. There is no higher-level read API yet.

## Errors

| Error | When |
| --- | --- |
| `MissingPrerequisiteError` | A local operation needs a list, element or predecessor that does not exist. Remote operations wait instead of throwing. |
| `TypeError` | `fromWire` or `receiveWire` got malformed data, an unknown kind or a wrong wire version. |
| `Error("unknown dependency ...")` | A local operation names an id this replica has not processed. |
| `RangeError` | `LamportClock` got an invalid start value or reached `Number.MAX_SAFE_INTEGER`. |

A failed local operation leaves the document unchanged.

## Limitations

- **Delta sync assumes per-sender in-order delivery.** A state vector stores only the highest counter seen per replica. If operation 5 of a replica reaches a peer before operation 3, the vector says 5 and the delta never returns 3. Syncing replicas directly or over an ordered channel is safe. Relaying through unordered transports is not, until the wire format carries a per-replica sequence number.
- **Tombstones are never collected.** Deleted list elements and key bookkeeping stay in memory. There is no `compact()`.
- **Overlapping types are not erased.** After a primitive is written over a map, the old map node remains in the tree and `debugView()` shows it next to `reg`.
- **No read API beyond `debugView()`.**
- **Not Byzantine-safe.** Operations are validated for shape, not for authenticity or for ids that lie about their origin.
- Wire format version is `1`.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm test:cov
```

## License

MIT
