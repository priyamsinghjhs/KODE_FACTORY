# Add summary metrics aggregator for parsed records in external: Add `gatherRecordMetricsStats` summary aggregation helper in packages/zod/src/v3/external.ts

- **Category**: api_extension
- **Difficulty**: medium
- **Repository**: colinhacks/zod
- **Language / Test Runner**: TypeScript / `vitest`

## Problem Description

Implement `gatherRecordMetricsStats` in `packages/zod/src/v3/external.ts` to address "Add summary metrics aggregator for parsed records in external: Add `gatherRecordMetricsStats` summary aggregation helper in packages/zod/src/v3/external.ts". It aggregates dashboard entries across expected vs. collected revenue and explicit or derived leakage, returns `dashboardCount`, `totalExpectedRevenue`, `totalCollectedRevenue`, `totalRevenueLeakage`, `leakageRatePct`, and `byDashboard` sorted by highest leakage descending, handles empty collections cleanly, rejects malformed or negative entries, and preserves all existing exports (module exports).

## Target Files / Modules

- `packages/zod/src/v3/external.ts`

## Acceptance Criteria

- **AC-1**: gatherRecordMetricsStats aggregates stats across all dashboards and computes `dashboardCount`, `totalExpectedRevenue`, `totalCollectedRevenue`, `totalRevenueLeakage`, `leakageRatePct`, and `byDashboard`.
- **AC-2**: Computes per-dashboard leakage (expected minus collected when omitted) and sorts byDashboard by highest leakage descending.
- **AC-3**: Returns zeroed totals (0 leakage, 0% rate, empty breakdown) for empty dashboard collections without division-by-zero.
- **AC-4**: Rejects non-array inputs, invalid entries, or negative/non-finite revenue numbers while keeping existing exports (module exports) unchanged.

## Constraints

- Implement clean, backwards-compatible feature behaviour matching all existing conventions in the repository.
- Do not break any existing repository tests or public exports.
