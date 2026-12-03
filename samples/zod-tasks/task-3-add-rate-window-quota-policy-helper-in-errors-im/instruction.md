# Add rate-window quota policy helper in errors: Implement configurable window allowance policy evaluation helper in packages/zod/src/v3/errors.ts preserving

- **Category**: behavior_change
- **Difficulty**: medium
- **Repository**: colinhacks/zod
- **Language / Test Runner**: TypeScript / `vitest`

## Problem Description

Export `validateRateWindow` in `packages/zod/src/v3/errors.ts` to guard rate window quota policy inputs for "Add rate-window quota policy helper in errors: Implement configurable window allowance policy evaluation helper in packages/zod/src/v3/errors.ts preserving". Normalizes string values, enforces non-empty finite values, and keeps existing exports (setErrorMap, getErrorMap) unchanged.

## Target Files / Modules

- `packages/zod/src/v3/errors.ts`

## Acceptance Criteria

- **AC-1**: validateRateWindow normalizes valid rate window quota policy strings and preserves finite scalar values.
- **AC-2**: validateRateWindow rejects null, undefined, blank strings, and non-finite numbers.
- **AC-3**: Existing module API (setErrorMap, getErrorMap) in packages/zod/src/v3/errors.ts remains backwards-compatible.

## Constraints

- Implement clean, backwards-compatible feature behaviour matching all existing conventions in the repository.
- Do not break any existing repository tests or public exports.
