import assert from "node:assert/strict";
import { test } from "vitest";
import { safeDivide } from "../../../mini/src/index";

test("AC-1: divides valid numbers accurately", () => {
  assert.equal(safeDivide(12, 3), 4);
  assert.equal(safeDivide(-9, 3), -3);
});
test("AC-2: rejects zero divisors and non-finite operands", () => {
  assert.throws(() => safeDivide(10, 0), RangeError);
  assert.throws(() => safeDivide(Infinity, 2), TypeError);
});
test("AC-3: exported helper is a function", () => {
  assert.equal(typeof safeDivide, "function");
});
