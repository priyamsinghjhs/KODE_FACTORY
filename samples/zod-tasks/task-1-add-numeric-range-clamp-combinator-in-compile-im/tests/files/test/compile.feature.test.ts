import assert from "node:assert/strict";
import { test } from "node:test";
import { clampValue } from "../packages/zod/src/compile";

test("AC-1: clamps values inside and beyond bounds", () => {
  assert.equal(clampValue(5, 0, 10), 5);
  assert.equal(clampValue(15, 0, 10), 10);
  assert.equal(clampValue(-2, 0, 10), 0);
});
test("AC-2: rejects non-finite numbers and inverted bounds", () => {
  assert.throws(() => clampValue(Number.NaN, 0, 10), TypeError);
  assert.throws(() => clampValue(5, 10, 0), RangeError);
});
test("AC-3: exported helper is a function", () => {
  assert.equal(typeof clampValue, "function");
});
