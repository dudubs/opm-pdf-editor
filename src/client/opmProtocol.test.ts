import { expect, test } from "bun:test";
import { mergeResults, parseOpm, toPageRect, usesXAmount } from "./opmProtocol";

const area = (over: any = {}) => ({ id: "a1", kind: "x-amount-price", page: 0, rect: [10, 20, 40, 34], data: { amount: 12 }, ...over });
const doc = (areas: any[], extra: any = {}) => JSON.stringify({ v: 1, areas, ...extra });

test("parses valid areas and normalises the rect", () => {
  const d = parseOpm(doc([area({ rect: [40, 34, 10, 20] })]))!;
  expect(d.areas).toHaveLength(1);
  expect(d.areas[0]!.rect).toEqual([10, 20, 40, 34]);
  expect(usesXAmount(d)).toBe(true);
});

test("rejects bad json, missing and future versions", () => {
  expect(parseOpm(null)).toBeNull();
  expect(parseOpm("nope")).toBeNull();
  expect(parseOpm(JSON.stringify({ areas: [] }))).toBeNull();
  expect(parseOpm(JSON.stringify({ v: 2, areas: [] }))).toBeNull();
});

test("skips malformed and duplicate areas", () => {
  const d = parseOpm(doc([area({ id: "" }), area({ page: -1 }), area({ rect: [1, 2, 3] }), area(), area()]))!;
  expect(d.areas).toHaveLength(1);
});

test("only other kinds: x-amount stays off", () => {
  expect(usesXAmount(parseOpm(doc([area({ kind: "other" })])))).toBe(false);
  expect(usesXAmount(null)).toBe(false);
});

test("toPageRect flips to a top-left origin", () => {
  expect(toPageRect([10, 20, 40, 34], 100)).toEqual({ x: 10, y: 66, width: 30, height: 14 });
});

test("mergeResults sets, removes, and keeps unknown kinds and fields", () => {
  const d = parseOpm(doc([area(), area({ id: "b", kind: "future", extra: 1 })], { apps: { x: 1 } }))!;
  const json = mergeResults(d, new Map<string, any>([["a1", { mode: "unit", price: 12.5 }]]))!;
  const out = JSON.parse(json);
  expect(out.areas[0].result).toEqual({ mode: "unit", price: 12.5 });
  expect(out.areas[1]).toEqual(d.raw.areas[1]);
  expect(out.apps).toEqual({ x: 1 });
  const back = mergeResults(parseOpm(json)!, new Map([["a1", null]]))!;
  expect("result" in JSON.parse(back).areas[0]).toBe(false);
});

test("mergeResults returns null when nothing changes", () => {
  const d = parseOpm(doc([area()]))!;
  expect(mergeResults(d, new Map([["a1", null]]))).toBeNull();
});
