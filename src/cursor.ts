/** Address of a key: the path of nested maps and the key inside the last one. */
export interface Cursor {
  readonly mapPath: readonly string[];
  readonly key: string;
}

export function cursorAt(mapPath: readonly string[], key: string): Cursor {
  return { mapPath: [...mapPath], key };
}
