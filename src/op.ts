import { cursorAt, type Cursor } from "./cursor.js";
import { LIST_HEAD, type ElemId, type ListHead } from "./model.js";
import { isTimestampStr, type LamportTimestamp, type TimestampStr } from "./timestamp.js";

export type JsonPrimitive = string | number | boolean | null;

export const WIRE_VERSION = 1;

interface BaseOp {
  readonly id: LamportTimestamp;
  readonly deps: ReadonlySet<TimestampStr>;
  readonly cursor: Cursor;
}

export interface OpAssignPrimitive extends BaseOp {
  readonly mut: { readonly kind: "assign_primitive"; readonly value: JsonPrimitive };
}

export interface OpAssignEmptyMap extends BaseOp {
  readonly mut: { readonly kind: "assign_empty_map" };
}

export interface OpAssignEmptyList extends BaseOp {
  readonly mut: { readonly kind: "assign_empty_list" };
}

export interface OpInsertListPrimitive extends BaseOp {
  readonly mut: {
    readonly kind: "insert_list_primitive";
    readonly after: ListHead | ElemId;
    readonly value: JsonPrimitive;
  };
}

export interface OpDeleteKey extends BaseOp {
  readonly mut: { readonly kind: "delete_key" };
}

export interface OpDeleteListElement extends BaseOp {
  readonly mut: { readonly kind: "delete_list_element"; readonly elementId: ElemId };
}

export interface OpAssignElemPrimitive extends BaseOp {
  readonly mut: {
    readonly kind: "assign_elem_primitive";
    readonly elementId: ElemId;
    readonly value: JsonPrimitive;
  };
}

export interface OpAssignElemEmptyMap extends BaseOp {
  readonly mut: { readonly kind: "assign_elem_empty_map"; readonly elementId: ElemId };
}

export interface OpAssignElemEmptyList extends BaseOp {
  readonly mut: { readonly kind: "assign_elem_empty_list"; readonly elementId: ElemId };
}

export interface OpAssignElemMapPrimitive extends BaseOp {
  readonly mut: {
    readonly kind: "assign_elem_map_primitive";
    readonly elementId: ElemId;
    readonly path: readonly string[];
    readonly key: string;
    readonly value: JsonPrimitive;
  };
}

export interface OpInsertElemListPrimitive extends BaseOp {
  readonly mut: {
    readonly kind: "insert_elem_list_primitive";
    readonly elementId: ElemId;
    readonly after: ListHead | ElemId;
    readonly value: JsonPrimitive;
  };
}

export interface OpDeleteElemListElement extends BaseOp {
  readonly mut: {
    readonly kind: "delete_elem_list_element";
    readonly elementId: ElemId;
    readonly childElementId: ElemId;
  };
}

export interface OpDeleteElemMapKey extends BaseOp {
  readonly mut: {
    readonly kind: "delete_elem_map_key";
    readonly elementId: ElemId;
    readonly path: readonly string[];
    readonly key: string;
  };
}

export type Operation =
  | OpAssignPrimitive
  | OpAssignEmptyMap
  | OpAssignEmptyList
  | OpInsertListPrimitive
  | OpDeleteKey
  | OpDeleteListElement
  | OpAssignElemPrimitive
  | OpAssignElemEmptyMap
  | OpAssignElemEmptyList
  | OpAssignElemMapPrimitive
  | OpInsertElemListPrimitive
  | OpDeleteElemListElement
  | OpDeleteElemMapKey;

export type Kind = Operation["mut"]["kind"];
export type OpOf<K extends Kind> = Extract<Operation, { mut: { kind: K } }>;

export type WireOperation = {
  version: number;
  id: LamportTimestamp;
  deps: TimestampStr[];
  cursor: Cursor;
  mut: Operation["mut"];
};

export function toWire(op: Operation): WireOperation {
  return {
    version: WIRE_VERSION,
    id: { c: op.id.c, p: op.id.p },
    deps: [...op.deps],
    cursor: cursorAt(op.cursor.mapPath, op.cursor.key),
    // Mutations are readonly and never changed after creation, so they are shared.
    mut: op.mut,
  };
}

function invalid(reason: string): TypeError {
  return new TypeError(`invalid wire operation: ${reason}`);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") throw invalid(`${label} must be a string`);
  return value;
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw invalid(`${label} must be an array of strings`);
  }
  return [...value];
}

function requireTimestampStr(value: unknown, label: string): TimestampStr {
  if (!isTimestampStr(value)) throw invalid(`${label} must be a timestamp like "3:replica"`);
  return value;
}

function requireAfter(value: unknown): ListHead | ElemId {
  if (value === LIST_HEAD) return LIST_HEAD;
  return requireTimestampStr(value, "after");
}

function requirePrimitive(value: unknown): JsonPrimitive {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw invalid("value must be a string, a finite number, a boolean or null");
}

function requireLamport(value: unknown): LamportTimestamp {
  if (typeof value !== "object" || value === null || !("c" in value) || !("p" in value)) {
    throw invalid("id must be an object with c and p");
  }
  const { c, p } = value;
  if (typeof c !== "number" || !Number.isSafeInteger(c) || c < 0 || typeof p !== "string") {
    throw invalid("id must be { c: non-negative integer, p: string }");
  }
  return { c, p };
}

function requireCursor(value: unknown): Cursor {
  if (typeof value !== "object" || value === null || !("mapPath" in value) || !("key" in value)) {
    throw invalid("cursor must have mapPath and key");
  }
  return cursorAt(
    requireStringArray(value.mapPath, "cursor.mapPath"),
    requireString(value.key, "cursor.key"),
  );
}

function requireDeps(value: unknown): TimestampStr[] {
  if (!Array.isArray(value)) throw invalid("deps must be an array");
  return value.map((item) => requireTimestampStr(item, "dependency"));
}

/**
 * Converts a wire operation into an {@link Operation}, validating its shape.
 * @throws {TypeError} When the input is malformed or has an unsupported version or kind.
 */
export function fromWire(w: WireOperation): Operation {
  const input: unknown = w;
  if (typeof input !== "object" || input === null) throw invalid("not an object");
  if (w.version !== WIRE_VERSION) throw invalid(`unsupported version ${String(w.version)}`);
  const mutInput: unknown = w.mut;
  if (typeof mutInput !== "object" || mutInput === null) throw invalid("mut must be an object");

  const base = {
    id: requireLamport(w.id),
    deps: new Set<TimestampStr>(requireDeps(w.deps)),
    cursor: requireCursor(w.cursor),
  };
  const kind: string = w.mut.kind;

  switch (w.mut.kind) {
    case "assign_primitive":
      return {
        ...base,
        mut: { kind: "assign_primitive", value: requirePrimitive(w.mut.value) },
      };
    case "assign_empty_map":
      return { ...base, mut: { kind: "assign_empty_map" } };
    case "assign_empty_list":
      return { ...base, mut: { kind: "assign_empty_list" } };
    case "insert_list_primitive":
      return {
        ...base,
        mut: {
          kind: "insert_list_primitive",
          after: requireAfter(w.mut.after),
          value: requirePrimitive(w.mut.value),
        },
      };
    case "delete_key":
      return { ...base, mut: { kind: "delete_key" } };
    case "delete_list_element":
      return {
        ...base,
        mut: {
          kind: "delete_list_element",
          elementId: requireTimestampStr(w.mut.elementId, "elementId"),
        },
      };
    case "assign_elem_primitive":
      return {
        ...base,
        mut: {
          kind: "assign_elem_primitive",
          elementId: requireTimestampStr(w.mut.elementId, "elementId"),
          value: requirePrimitive(w.mut.value),
        },
      };
    case "assign_elem_empty_map":
      return {
        ...base,
        mut: {
          kind: "assign_elem_empty_map",
          elementId: requireTimestampStr(w.mut.elementId, "elementId"),
        },
      };
    case "assign_elem_empty_list":
      return {
        ...base,
        mut: {
          kind: "assign_elem_empty_list",
          elementId: requireTimestampStr(w.mut.elementId, "elementId"),
        },
      };
    case "assign_elem_map_primitive":
      return {
        ...base,
        mut: {
          kind: "assign_elem_map_primitive",
          elementId: requireTimestampStr(w.mut.elementId, "elementId"),
          path: requireStringArray(w.mut.path, "path"),
          key: requireString(w.mut.key, "key"),
          value: requirePrimitive(w.mut.value),
        },
      };
    case "insert_elem_list_primitive":
      return {
        ...base,
        mut: {
          kind: "insert_elem_list_primitive",
          elementId: requireTimestampStr(w.mut.elementId, "elementId"),
          after: requireAfter(w.mut.after),
          value: requirePrimitive(w.mut.value),
        },
      };
    case "delete_elem_list_element":
      return {
        ...base,
        mut: {
          kind: "delete_elem_list_element",
          elementId: requireTimestampStr(w.mut.elementId, "elementId"),
          childElementId: requireTimestampStr(w.mut.childElementId, "childElementId"),
        },
      };
    case "delete_elem_map_key":
      return {
        ...base,
        mut: {
          kind: "delete_elem_map_key",
          elementId: requireTimestampStr(w.mut.elementId, "elementId"),
          path: requireStringArray(w.mut.path, "path"),
          key: requireString(w.mut.key, "key"),
        },
      };
    default:
      throw invalid(`unknown mutation kind "${kind}"`);
  }
}

export function isOp<K extends Kind>(op: Operation, kind: K): op is OpOf<K> {
  return op.mut.kind === kind;
}
