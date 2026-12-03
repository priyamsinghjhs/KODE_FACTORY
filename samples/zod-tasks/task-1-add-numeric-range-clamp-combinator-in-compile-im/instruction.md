# Add numeric range clamp combinator in compile: Implement a strict finite-number `clamp` transformation helper in packages/zod/src/compile.ts preserving

- **Category**: feature
- **Difficulty**: easy
- **Repository**: colinhacks/zod
- **Language / Test Runner**: TypeScript / `vitest`

## Problem Description

Export `clampValue` in `packages/zod/src/compile.ts` for "Add numeric range clamp combinator in compile: Implement a strict finite-number `clamp` transformation helper in packages/zod/src/compile.ts preserving". Clamps finite numeric inputs cleanly within [min, max], validates bounds ordering and numeric types, and preserves existing exports (module exports).

## Target Files / Modules

- `packages/zod/src/compile.ts`

## Acceptance Criteria

- **AC-1**: clampValue returns in-range numbers unchanged and clamps values below min or above max to the nearest bound.
- **AC-2**: clampValue throws a descriptive error when bounds are inverted (min > max) or inputs are non-finite / non-numeric.
- **AC-3**: All existing exports (module exports) in packages/zod/src/compile.ts remain backwards-compatible.

## Constraints

- Implement clean, backwards-compatible feature behaviour matching all existing conventions in the repository.
- Do not break any existing repository tests or public exports.
