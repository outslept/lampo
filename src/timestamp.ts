export type ReplicaID = string;

export interface LamportTimestamp {
  readonly c: number;
  readonly p: ReplicaID;
}

export type TimestampStr = `${number}:${ReplicaID}`;

const COUNTER_PATTERN = /^\d+$/;

function parseCounter(text: string): number {
  const counter = Number(text);
  if (!COUNTER_PATTERN.test(text) || !Number.isSafeInteger(counter)) {
    throw new Error(`invalid Lamport counter: "${text}"`);
  }
  return counter;
}

function isCounter(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function cmpTimestamp(a: LamportTimestamp, b: LamportTimestamp): number {
  if (a.c < b.c) return -1;
  if (a.c > b.c) return 1;
  if (a.p < b.p) return -1;
  if (a.p > b.p) return 1;
  return 0;
}

export function tsToString(ts: LamportTimestamp): TimestampStr {
  return `${ts.c}:${ts.p}`;
}

/** Accepts `"<counter>:<replica>"`. The replica id may contain `:`; the first one separates. */
export function isTimestampStr(value: unknown): value is TimestampStr {
  if (typeof value !== "string") return false;
  const separator = value.indexOf(":");
  if (separator < 1) return false;
  const counter = value.slice(0, separator);
  return COUNTER_PATTERN.test(counter) && Number.isSafeInteger(Number(counter));
}

/** @throws {Error} When the string is not a valid timestamp. */
export function tsFromString(s: string): LamportTimestamp {
  const separator = s.indexOf(":");
  if (separator === -1) throw new Error(`invalid Lamport timestamp string: "${s}"`);
  return { c: parseCounter(s.slice(0, separator)), p: s.slice(separator + 1) };
}

export function cmpTimestampStr(a: TimestampStr, b: TimestampStr): number {
  if (a === b) return 0;
  return cmpTimestamp(tsFromString(a), tsFromString(b));
}

export class LamportClock {
  private counter: number;
  readonly replicaId: ReplicaID;

  /** @throws {RangeError} When `startAt` is not a non-negative safe integer. */
  constructor(replicaId: ReplicaID, startAt = 0) {
    if (!isCounter(startAt)) {
      throw new RangeError(`clock start must be a non-negative safe integer, got ${startAt}`);
    }
    this.replicaId = replicaId;
    this.counter = startAt;
  }

  observe(ts: LamportTimestamp): void {
    if (ts.c > this.counter) this.counter = ts.c;
  }

  /** @throws {RangeError} When the counter would leave the safe integer range. */
  tick(seenExternalCounter?: number): LamportTimestamp {
    if (seenExternalCounter !== undefined) {
      this.counter = Math.max(this.counter, seenExternalCounter);
    }
    if (this.counter >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError("Lamport counter overflow");
    }
    this.counter += 1;
    return { c: this.counter, p: this.replicaId };
  }

  current(): number {
    return this.counter;
  }
}
