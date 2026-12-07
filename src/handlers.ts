import type { Cursor } from "./cursor.js";
import { MissingPrerequisiteError } from "./errors.js";
import {
  createElemContainer,
  createListNode,
  createMapNode,
  createRegNode,
  LIST_TAIL,
  namespaceKey,
  type ElemContainer,
  type ElemId,
  type ListNextKey,
  type ListNextVal,
  type ListNode,
  type MapNode,
  type RegNode,
} from "./model.js";
import {
  isOp,
  type JsonPrimitive,
  type Kind,
  type OpAssignElemEmptyList,
  type OpAssignElemEmptyMap,
  type OpAssignElemMapPrimitive,
  type OpAssignElemPrimitive,
  type OpAssignEmptyList,
  type OpAssignEmptyMap,
  type OpAssignPrimitive,
  type OpDeleteElemListElement,
  type OpDeleteElemMapKey,
  type OpDeleteKey,
  type OpDeleteListElement,
  type OpInsertElemListPrimitive,
  type OpInsertListPrimitive,
  type OpOf,
  type Operation,
} from "./op.js";
import { cmpTimestampStr, tsToString, type TimestampStr } from "./timestamp.js";
import {
  addPresenceForKey,
  clearElementContainerCausally,
  clearKeyCausally,
  ensureMap,
  findMap,
  getListNodeAt,
} from "./tree.js";

// Every handler validates first and mutates afterwards, so a handler that throws
// leaves the document untouched.

function isElemId(value: ListNextVal): value is ElemId {
  return value !== LIST_TAIL;
}

function requireList(root: MapNode, cursor: Cursor): ListNode {
  const list = getListNodeAt(root, cursor.mapPath, cursor.key);
  if (list === undefined) {
    throw new MissingPrerequisiteError(
      `list "${cursor.key}" does not exist; assign an empty list first`,
    );
  }
  return list;
}

function requireElement(list: ListNode, elementId: ElemId): void {
  if (!list.next.has(elementId)) {
    throw new MissingPrerequisiteError(`unknown list element ${elementId}`);
  }
}

function requirePredecessor(list: ListNode, after: ListNextKey): void {
  if (!list.next.has(after)) {
    throw new MissingPrerequisiteError(`unknown predecessor ${after}`);
  }
}

function getOrCreateReg(parent: MapNode, key: string): RegNode {
  const nsKey = namespaceKey("regT", key);
  const existing = parent.entries.get(nsKey);
  if (existing === undefined) {
    const created = createRegNode();
    parent.entries.set(nsKey, created);
    return created;
  }
  if (existing.kind !== "reg")
    throw new Error(`corrupt document: ${nsKey} holds a ${existing.kind}`);
  return existing;
}

function getOrCreateMap(parent: MapNode, key: string): MapNode {
  const nsKey = namespaceKey("mapT", key);
  const existing = parent.entries.get(nsKey);
  if (existing === undefined) {
    const created = createMapNode();
    parent.entries.set(nsKey, created);
    return created;
  }
  if (existing.kind !== "map")
    throw new Error(`corrupt document: ${nsKey} holds a ${existing.kind}`);
  return existing;
}

function getOrCreateList(parent: MapNode, key: string): ListNode {
  const nsKey = namespaceKey("listT", key);
  const existing = parent.entries.get(nsKey);
  if (existing === undefined) {
    const created = createListNode();
    parent.entries.set(nsKey, created);
    return created;
  }
  if (existing.kind !== "list")
    throw new Error(`corrupt document: ${nsKey} holds a ${existing.kind}`);
  return existing;
}

/** Creates the path, drops what the writer has seen and marks the key as written. */
function prepareKeyWrite(
  root: MapNode,
  cursor: Cursor,
  deps: ReadonlySet<TimestampStr>,
  idStr: TimestampStr,
): MapNode {
  const parent = ensureMap(root, cursor.mapPath, idStr);
  clearKeyCausally(parent, cursor.key, deps);
  addPresenceForKey(parent, cursor.key, idStr);
  return parent;
}

/**
 * Marks a list key and its ancestors as written by `idStr`, so that a later
 * overwrite of the key sees this operation among its dependencies.
 * The list must exist.
 */
function touchListKey(root: MapNode, cursor: Cursor, idStr: TimestampStr): void {
  addPresenceForKey(ensureMap(root, cursor.mapPath, idStr), cursor.key, idStr);
}

function markElementPresent(list: ListNode, elementId: ElemId, idStr: TimestampStr): void {
  const pres = list.presence.get(elementId);
  if (pres) pres.add(idStr);
  else list.presence.set(elementId, new Set([idStr]));
}

function elementContainer(list: ListNode, elementId: ElemId): ElemContainer {
  const existing = list.elements.get(elementId);
  if (existing) return existing;
  const created = createElemContainer();
  list.elements.set(elementId, created);
  return created;
}

/** RGA insertion: skip following elements with a greater id. The predecessor must exist. */
function insertListElement(
  list: ListNode,
  prev: ListNextKey,
  idStr: ElemId,
  value: JsonPrimitive,
): void {
  let at: ListNextKey = prev;
  let next: ListNextVal = list.next.get(prev) ?? LIST_TAIL;
  while (isElemId(next) && cmpTimestampStr(idStr, next) < 0) {
    at = next;
    next = list.next.get(at) ?? LIST_TAIL;
  }
  list.next.set(at, idStr);
  list.next.set(idStr, next);
  markElementPresent(list, idStr, idStr);
  elementContainer(list, idStr).reg = { kind: "reg", values: new Map([[idStr, value]]) };
}

function handleAssignPrimitive(root: MapNode, op: OpAssignPrimitive): void {
  const idStr = tsToString(op.id);
  const parent = prepareKeyWrite(root, op.cursor, op.deps, idStr);
  getOrCreateReg(parent, op.cursor.key).values.set(idStr, op.mut.value);
}

function handleAssignEmptyMap(root: MapNode, op: OpAssignEmptyMap): void {
  const parent = prepareKeyWrite(root, op.cursor, op.deps, tsToString(op.id));
  getOrCreateMap(parent, op.cursor.key);
}

function handleAssignEmptyList(root: MapNode, op: OpAssignEmptyList): void {
  const parent = prepareKeyWrite(root, op.cursor, op.deps, tsToString(op.id));
  getOrCreateList(parent, op.cursor.key);
}

function handleInsertListPrimitive(root: MapNode, op: OpInsertListPrimitive): void {
  const idStr = tsToString(op.id);
  const list = requireList(root, op.cursor);
  requirePredecessor(list, op.mut.after);
  touchListKey(root, op.cursor, idStr);
  insertListElement(list, op.mut.after, idStr, op.mut.value);
}

function handleDeleteKey(root: MapNode, op: OpDeleteKey): void {
  const parent = findMap(root, op.cursor.mapPath);
  if (parent) clearKeyCausally(parent, op.cursor.key, op.deps);
}

function handleDeleteListElement(root: MapNode, op: OpDeleteListElement): void {
  const list = getListNodeAt(root, op.cursor.mapPath, op.cursor.key);
  const pres = list?.presence.get(op.mut.elementId);
  if (list === undefined || pres === undefined) return;
  for (const d of op.deps) pres.delete(d);
  const container = list.elements.get(op.mut.elementId);
  if (container) clearElementContainerCausally(container, op.deps);
}

function handleAssignElemPrimitive(root: MapNode, op: OpAssignElemPrimitive): void {
  const idStr = tsToString(op.id);
  const list = requireList(root, op.cursor);
  requireElement(list, op.mut.elementId);
  touchListKey(root, op.cursor, idStr);
  markElementPresent(list, op.mut.elementId, idStr);
  const container = elementContainer(list, op.mut.elementId);
  clearElementContainerCausally(container, op.deps);
  const reg = container.reg ?? createRegNode();
  container.reg = reg;
  reg.values.set(idStr, op.mut.value);
}

function handleAssignElemEmptyMap(root: MapNode, op: OpAssignElemEmptyMap): void {
  const idStr = tsToString(op.id);
  const list = requireList(root, op.cursor);
  requireElement(list, op.mut.elementId);
  touchListKey(root, op.cursor, idStr);
  markElementPresent(list, op.mut.elementId, idStr);
  const container = elementContainer(list, op.mut.elementId);
  container.map = container.map ?? createMapNode();
  clearElementContainerCausally(container, op.deps);
}

function handleAssignElemEmptyList(root: MapNode, op: OpAssignElemEmptyList): void {
  const idStr = tsToString(op.id);
  const list = requireList(root, op.cursor);
  requireElement(list, op.mut.elementId);
  touchListKey(root, op.cursor, idStr);
  markElementPresent(list, op.mut.elementId, idStr);
  const container = elementContainer(list, op.mut.elementId);
  container.list = container.list ?? createListNode();
  clearElementContainerCausally(container, op.deps);
}

function handleAssignElemMapPrimitive(root: MapNode, op: OpAssignElemMapPrimitive): void {
  const idStr = tsToString(op.id);
  const list = requireList(root, op.cursor);
  requireElement(list, op.mut.elementId);
  touchListKey(root, op.cursor, idStr);
  markElementPresent(list, op.mut.elementId, idStr);
  const container = elementContainer(list, op.mut.elementId);
  const map = container.map ?? createMapNode();
  container.map = map;
  const parent = ensureMap(map, op.mut.path, idStr);
  clearKeyCausally(parent, op.mut.key, op.deps);
  addPresenceForKey(parent, op.mut.key, idStr);
  getOrCreateReg(parent, op.mut.key).values.set(idStr, op.mut.value);
}

function handleInsertElemListPrimitive(root: MapNode, op: OpInsertElemListPrimitive): void {
  const idStr = tsToString(op.id);
  const outer = requireList(root, op.cursor);
  requireElement(outer, op.mut.elementId);
  const container = outer.elements.get(op.mut.elementId) ?? createElemContainer();
  const inner = container.list ?? createListNode();
  requirePredecessor(inner, op.mut.after);

  touchListKey(root, op.cursor, idStr);
  markElementPresent(outer, op.mut.elementId, idStr);
  container.list = inner;
  outer.elements.set(op.mut.elementId, container);
  insertListElement(inner, op.mut.after, idStr, op.mut.value);
}

function handleDeleteElemListElement(root: MapNode, op: OpDeleteElemListElement): void {
  const outer = getListNodeAt(root, op.cursor.mapPath, op.cursor.key);
  const inner = outer?.elements.get(op.mut.elementId)?.list;
  const pres = inner?.presence.get(op.mut.childElementId);
  if (inner === undefined || pres === undefined) return;
  for (const d of op.deps) pres.delete(d);
  const payload = inner.elements.get(op.mut.childElementId);
  if (payload) clearElementContainerCausally(payload, op.deps);
}

function handleDeleteElemMapKey(root: MapNode, op: OpDeleteElemMapKey): void {
  const outer = getListNodeAt(root, op.cursor.mapPath, op.cursor.key);
  const map = outer?.elements.get(op.mut.elementId)?.map;
  if (map === undefined) return;
  const parent = findMap(map, op.mut.path);
  if (parent) clearKeyCausally(parent, op.mut.key, op.deps);
}

function expectOp<K extends Kind>(op: Operation, kind: K): OpOf<K> {
  if (!isOp(op, kind)) throw new Error(`expected ${kind}, got ${op.mut.kind}`);
  return op;
}

/**
 * Applies one operation to the tree.
 * @throws {MissingPrerequisiteError} When the operation needs a list, element or predecessor that
 * does not exist yet. The tree is unchanged in that case.
 */
export function applyOperation(root: MapNode, op: Operation): void {
  const kind: Kind = op.mut.kind;
  switch (kind) {
    case "assign_primitive":
      return handleAssignPrimitive(root, expectOp(op, kind));
    case "assign_empty_map":
      return handleAssignEmptyMap(root, expectOp(op, kind));
    case "assign_empty_list":
      return handleAssignEmptyList(root, expectOp(op, kind));
    case "insert_list_primitive":
      return handleInsertListPrimitive(root, expectOp(op, kind));
    case "delete_key":
      return handleDeleteKey(root, expectOp(op, kind));
    case "delete_list_element":
      return handleDeleteListElement(root, expectOp(op, kind));
    case "assign_elem_primitive":
      return handleAssignElemPrimitive(root, expectOp(op, kind));
    case "assign_elem_empty_map":
      return handleAssignElemEmptyMap(root, expectOp(op, kind));
    case "assign_elem_empty_list":
      return handleAssignElemEmptyList(root, expectOp(op, kind));
    case "assign_elem_map_primitive":
      return handleAssignElemMapPrimitive(root, expectOp(op, kind));
    case "insert_elem_list_primitive":
      return handleInsertElemListPrimitive(root, expectOp(op, kind));
    case "delete_elem_list_element":
      return handleDeleteElemListElement(root, expectOp(op, kind));
    case "delete_elem_map_key":
      return handleDeleteElemMapKey(root, expectOp(op, kind));
    default:
      throw new Error(`unknown operation kind: ${String(kind)}`);
  }
}
