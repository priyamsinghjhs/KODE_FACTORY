# Add deterministic ratio computation helper in index: Implement safe ratio quotient helper rejecting zero divisors and non-finite operands in

- **Category**: schema_rule
- **Difficulty**: hard
- **Repository**: colinhacks/zod
- **Language / Test Runner**: TypeScript / `vitest`

## Problem Description

Export `safeDivide` in `packages/mini/src/index.ts` for "Add deterministic ratio computation helper in index: Implement safe ratio quotient helper rejecting zero divisors and non-finite operands in". Computes finite quotients accurately, blocks division by zero and non-numeric operands, and keeps existing exports (module exports) unchanged.

## Target Files / Modules

- `packages/mini/src/index.ts`

## Acceptance Criteria

- **AC-1**: safeDivide accurately divides valid finite positive and negative operands.
- **AC-2**: safeDivide rejects zero denominators and non-finite or non-numeric inputs with clear exceptions.
- **AC-3**: Existing API exports (module exports) in packages/mini/src/index.ts remain intact.

## Constraints

- Implement clean, backwards-compatible feature behaviour matching all existing conventions in the repository.
- Do not break any existing repository tests or public exports.
