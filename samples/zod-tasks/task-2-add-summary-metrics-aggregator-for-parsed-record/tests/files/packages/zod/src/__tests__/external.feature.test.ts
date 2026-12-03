import assert from "node:assert/strict";
import { test } from "vitest";
import { gatherRecordMetricsStats } from "../v3/external";

test("AC-1 & AC-2: aggregates all dashboard revenue totals and sorts leakage descending", () => {
  const stats = gatherRecordMetricsStats([
    { name: "Subscriptions", expectedRevenue: 500, collectedRevenue: 500 },
    { name: "Enterprise Billing", expectedRevenue: 1000, collectedRevenue: 850 },
  ]);
  assert.equal(stats.dashboardCount, 2);
  assert.equal(stats.totalExpectedRevenue, 1500);
  assert.equal(stats.totalCollectedRevenue, 1350);
  assert.equal(stats.totalRevenueLeakage, 150);
  assert.equal(stats.leakageRatePct, 10);
  assert.equal(stats.byDashboard[0].name, "Enterprise Billing");
});
test("AC-3: handles empty dashboard list cleanly", () => {
  const empty = gatherRecordMetricsStats([]);
  assert.equal(empty.dashboardCount, 0);
  assert.equal(empty.totalRevenueLeakage, 0);
  assert.equal(empty.leakageRatePct, 0);
});
test("AC-4: rejects invalid dashboard inputs and negative revenue values", () => {
  assert.throws(() => gatherRecordMetricsStats(null), TypeError);
  assert.throws(() => gatherRecordMetricsStats([{ name: "Bad", expectedRevenue: -5, collectedRevenue: 0 }]), RangeError);
});
test("AC-3: exported helper is a function", () => {
  assert.equal(typeof gatherRecordMetricsStats, "function");
});
