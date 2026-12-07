import {
  createMapNode,
  LIST_HEAD,
  LIST_TAIL,
  namespaceKey,
  type ElemContainer,
  type ElemId,
  type ListNode,
  type MapNode,
  type RegNode,
} from "./model.js";
import type { TimestampStr } from "./timestamp.js";

/** Follows `mapPath` without creating anything. */
export function findMap(root: MapNode, mapPath: readonly string[]): MapNode | undefined {
  let node: MapNode = root;
  for (const key of mapPath) {
    const next = node.entries.get(namespaceKey("mapT", key));
    if (next === undefined || next.kind !== "map") return undefined;
    node = next;
  }
  return node;
}

/**
 * Follows `mapPath`, creating missing maps and marking every key on the way
 * as written by `opId`.
 */
export function ensureMap(root: MapNode, mapPath: readonly string[], opId: TimestampStr): MapNode {
  let node: MapNode = root;
  for (const key of mapPath) {
    addPresenceForKey(node, key, opId);
    const nsKey = namespaceKey("mapT", key);
    const existing = node.entries.get(nsKey);
    if (existing === undefined) {
      const created = createMapNode();
      node.entries.set(nsKey, created);
      node = created;
    } else if (existing.kind === "map") {
      node = existing;
    } else {
      throw new Error(`corrupt document: ${nsKey} holds a ${existing.kind}`);
    }
  }
  return node;
}

export function addPresenceForKey(mapNode: MapNode, plainKey: string, opIdStr: TimestampStr): void {
  const existing = mapNode.presence.get(plainKey);
  if (existing) existing.add(opIdStr);
  else mapNode.presence.set(plainKey, new Set([opIdStr]));
}

export function clearKeyCausally(
  parent: MapNode,
  plainKey: string,
  deps: ReadonlySet<TimestampStr>,
): void {
  const pres = parent.presence.get(plainKey);
  if (pres) for (const d of deps) pres.delete(d);

  const reg = parent.entries.get(namespaceKey("regT", plainKey));
  if (reg?.kind === "reg") clearRegisterCausally(reg, deps);

  const map = parent.entries.get(namespaceKey("mapT", plainKey));
  if (map?.kind === "map") clearMapCausally(map, deps);

  const list = parent.entries.get(namespaceKey("listT", plainKey));
  if (list?.kind === "list") clearListCausally(list, deps);
}

export function clearRegisterCausally(reg: RegNode, deps: ReadonlySet<TimestampStr>): void {
  for (const d of deps) reg.values.delete(d);
}

export function clearMapCausally(map: MapNode, deps: ReadonlySet<TimestampStr>): void {
  for (const plainKey of map.presence.keys()) clearKeyCausally(map, plainKey, deps);
}

/** Yields every element id in list order, including deleted ones. */
export function* iterateListIds(list: ListNode): IterableIterator<ElemId> {
  let cur = list.next.get(LIST_HEAD);
  while (cur && cur !== LIST_TAIL) {
    const id = cur;
    yield id;
    cur = list.next.get(id);
  }
}

/** Yields the ids of elements that are not deleted, in list order. */
export function* iterateLiveIds(list: ListNode): IterableIterator<ElemId> {
  for (const id of iterateListIds(list)) {
    if ((list.presence.get(id)?.size ?? 0) > 0) yield id;
  }
}

export function clearListCausally(list: ListNode, deps: ReadonlySet<TimestampStr>): void {
  for (const id of iterateListIds(list)) {
    const pres = list.presence.get(id);
    if (pres) for (const d of deps) pres.delete(d);
    const container = list.elements.get(id);
    if (container) clearElementContainerCausally(container, deps);
  }
}

export function clearElementContainerCausally(
  container: ElemContainer,
  deps: ReadonlySet<TimestampStr>,
): void {
  if (container.reg) clearRegisterCausally(container.reg, deps);
  if (container.map) clearMapCausally(container.map, deps);
  if (container.list) clearListCausally(container.list, deps);
}

export function getListNodeAt(
  root: MapNode,
  mapPath: readonly string[],
  listKey: string,
): ListNode | undefined {
  const parent = findMap(root, mapPath);
  const list = parent?.entries.get(namespaceKey("listT", listKey));
  return list?.kind === "list" ? list : undefined;
}
