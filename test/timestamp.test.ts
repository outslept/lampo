import { describe, expect, it } from "vitest";
import {
  cmpTimestamp,
  cmpTimestampStr,
  isTimestampStr,
  LamportClock,
  tsFromString,
  tsToString,
  type TimestampStr,
} from "../src/index.js";

describe("tsFromString / tsToString", () => {
  it("roundtrips", () => {
    const ts = tsFromString("10:replica-a");
    expect(ts).toEqual({ c: 10, p: "replica-a" });
    expect(tsToString(ts)).toBe("10:replica-a");
  });

  it("splits on the first colon only, so replica ids may contain colons", () => {
    expect(tsFromString("5:a:b")).toEqual({ c: 5, p: "a:b" });
    expect(isTimestampStr("5:a:b")).toBe(true);
  });

  it.each([
    "",
    "invalid",
    ":a",
    "NaN:a",
    " 5:a",
    "5 :a",
    "0x10:a",
    "1e3:a",
    "1.5:a",
    "-1:a",
    "+1:a",
    "9007199254740993:a",
  ])("rejects %j", (value) => {
    expect(() => tsFromString(value)).toThrow();
    expect(isTimestampStr(value)).toBe(false);
  });

  it("accepts ordinary timestamps", () => {
    expect(isTimestampStr("1:a")).toBe(true);
    expect(isTimestampStr("123:replica-b")).toBe(true);
  });
});

describe("ordering", () => {
  it("compares counters numerically, then replica ids", () => {
    expect(cmpTimestampStr("2:b", "10:a")).toBe(-1);
    expect(cmpTimestampStr("10:a", "10:b")).toBe(-1);
    expect(cmpTimestampStr("10:b", "10:a")).toBe(1);
    expect(cmpTimestampStr("10:a", "10:a")).toBe(0);
  });

  it("compares parsed timestamps the same way", () => {
    expect(cmpTimestamp({ c: 1, p: "a" }, { c: 2, p: "a" })).toBe(-1);
    expect(cmpTimestamp({ c: 2, p: "a" }, { c: 1, p: "z" })).toBe(1);
    expect(cmpTimestamp({ c: 1, p: "a" }, { c: 1, p: "b" })).toBe(-1);
    expect(cmpTimestamp({ c: 1, p: "a" }, { c: 1, p: "a" })).toBe(0);
  });

  it("works as a sort comparator", () => {
    const ids: TimestampStr[] = ["10:a", "2:b", "2:a"];
    expect(ids.sort(cmpTimestampStr)).toEqual(["2:a", "2:b", "10:a"]);
  });
});

describe("LamportClock", () => {
  it("starts from zero by default", () => {
    expect(new LamportClock("r1").tick()).toEqual({ c: 1, p: "r1" });
  });

  it("advances on tick and observe", () => {
    const clock = new LamportClock("r1", 5);
    expect(clock.tick()).toEqual({ c: 6, p: "r1" });
    clock.observe({ c: 20, p: "r2" });
    expect(clock.tick()).toEqual({ c: 21, p: "r1" });
  });

  it("never moves backwards when observing an older timestamp", () => {
    const clock = new LamportClock("r1", 10);
    clock.observe({ c: 3, p: "r2" });
    expect(clock.tick()).toEqual({ c: 11, p: "r1" });
  });

  it.each([-1, 2 ** 53])("rejects start value %s", (startAt) => {
    expect(() => new LamportClock("r1", startAt)).toThrow(RangeError);
  });

  it("refuses to overflow", () => {
    const clock = new LamportClock("r1", Number.MAX_SAFE_INTEGER);
    expect(() => clock.tick()).toThrow(RangeError);
  });
});
