import assert from "node:assert/strict";
import { test } from "vitest";
import { validateRateWindow } from "../v3/errors";

test("AC-1: trims valid strings and returns valid scalars", () => {
  assert.equal(validateRateWindow("  valid  "), "valid");
  assert.equal(validateRateWindow(123), 123);
});
test("AC-2: rejects null, blank strings, and NaN", () => {
  assert.throws(() => validateRateWindow(null), TypeError);
  assert.throws(() => validateRateWindow("   "), RangeError);
  assert.throws(() => validateRateWindow(Number.NaN), RangeError);
});
test("AC-3: exported helper is a function", () => {
  assert.equal(typeof validateRateWindow, "function");
});
