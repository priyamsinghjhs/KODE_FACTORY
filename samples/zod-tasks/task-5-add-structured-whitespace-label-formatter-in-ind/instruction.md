# Add structured whitespace/label formatter in index: Implement normalized prefix-aware value formatting helper in packages/zod/src/index.ts preserving existing

- **Category**: composition
- **Difficulty**: medium
- **Repository**: colinhacks/zod
- **Language / Test Runner**: TypeScript / `vitest`

## Problem Description

Export `validateStructuredWhitespace` in `packages/zod/src/index.ts` to guard structured whitespace label formatter inputs for "Add structured whitespace/label formatter in index: Implement normalized prefix-aware value formatting helper in packages/zod/src/index.ts preserving existing". Normalizes string values, enforces non-empty finite values, and keeps existing exports (module exports) unchanged.

## Target Files / Modules

- `packages/zod/src/index.ts`

## Acceptance Criteria

- **AC-1**: validateStructuredWhitespace normalizes valid structured whitespace label formatter strings and preserves finite scalar values.
- **AC-2**: validateStructuredWhitespace rejects null, undefined, blank strings, and non-finite numbers.
- **AC-3**: Existing module API (module exports) in packages/zod/src/index.ts remains backwards-compatible.

## Constraints

- Implement clean, backwards-compatible feature behaviour matching all existing conventions in the repository.
- Do not break any existing repository tests or public exports.
