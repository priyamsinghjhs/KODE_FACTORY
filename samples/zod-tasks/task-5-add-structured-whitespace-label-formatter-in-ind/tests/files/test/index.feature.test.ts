import assert from "node:assert/strict";
import { test } from "node:test";
import { validateStructuredWhitespace } from "../packages/zod/src/index";

test("AC-1: trims valid strings and returns valid scalars", () => {
  assert.equal(validateStructuredWhitespace("  valid  "), "valid");
  assert.equal(validateStructuredWhitespace(123), 123);
});
test("AC-2: rejects null, blank strings, and NaN", () => {
  assert.throws(() => validateStructuredWhitespace(null), TypeError);
  assert.throws(() => validateStructuredWhitespace("   "), RangeError);
  assert.throws(() => validateStructuredWhitespace(Number.NaN), RangeError);
});
test("AC-3: exported helper is a function", () => {
  assert.equal(typeof validateStructuredWhitespace, "function");
});
