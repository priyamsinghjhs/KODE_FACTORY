#!/usr/bin/env bash
set -u
mkdir -p /logs/verifier
cd /app
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Copy generated feature tests into /app preserving exact repo-relative paths
if [ -d "${SCRIPT_DIR}/files" ]; then
  cp -r "${SCRIPT_DIR}/files/." /app/
fi

P2P_FAILED=0
for p2p in "harbor-zod-tasks/task-1-task-1-add-bounded-range-clamp-helper-in-play-implement/tests/fail_to_pass.json" "harbor-zod-tasks/task-1-task-1-add-bounded-range-clamp-helper-in-play-implement/tests/files/packages/zod/src/__tests__/compile_helper_scope.feature.test.ts" "harbor-zod-tasks/task-1-task-1-add-bounded-range-clamp-helper-in-play-implement/tests/pass_to_pass.json" "harbor-zod-tasks/task-1-task-1-add-bounded-range-clamp-helper-in-play-implement/tests/test.sh" "harbor-zod-tasks/task-2-task-1-add-aggregated-summary-metrics-helper-in-mm-add-/tests/fail_to_pass.json" "harbor-zod-tasks/task-2-task-1-add-aggregated-summary-metrics-helper-in-mm-add-/tests/files/packages/zod/src/__tests__/breakdown.feature.test.ts" "harbor-zod-tasks/task-2-task-1-add-aggregated-summary-metrics-helper-in-mm-add-/tests/pass_to_pass.json" "harbor-zod-tasks/task-2-task-1-add-aggregated-summary-metrics-helper-in-mm-add-/tests/test.sh" "harbor-zod-tasks/task-3-task-1-add-quota-window-policy-helper-in-vitest-root-im/tests/fail_to_pass.json" "harbor-zod-tasks/task-3-task-1-add-quota-window-policy-helper-in-vitest-root-im/tests/files/packages/zod/src/__tests__/vitest_root.feature.test.ts" "harbor-zod-tasks/task-3-task-1-add-quota-window-policy-helper-in-vitest-root-im/tests/pass_to_pass.json" "harbor-zod-tasks/task-3-task-1-add-quota-window-policy-helper-in-vitest-root-im/tests/test.sh" "harbor-zod-tasks/task-4-task-1-add-finite-safe-division-combinator-in-vitest-co/tests/fail_to_pass.json" "harbor-zod-tasks/task-4-task-1-add-finite-safe-division-combinator-in-vitest-co/tests/files/packages/zod/src/__tests__/vitest_config.feature.test.ts" "harbor-zod-tasks/task-4-task-1-add-finite-safe-division-combinator-in-vitest-co/tests/pass_to_pass.json" "harbor-zod-tasks/task-4-task-1-add-finite-safe-division-combinator-in-vitest-co/tests/test.sh" "harbor-zod-tasks/task-5-task-1-add-structured-display-formatter-helper-in-vites/tests/fail_to_pass.json" "harbor-zod-tasks/task-5-task-1-add-structured-display-formatter-helper-in-vites/tests/files/packages/zod/src/__tests__/vitest_compile_config.feature.test.ts" "harbor-zod-tasks/task-5-task-1-add-structured-display-formatter-helper-in-vites/tests/pass_to_pass.json" "harbor-zod-tasks/task-5-task-1-add-structured-display-formatter-helper-in-vites/tests/test.sh" "packages/docs/content/api.test.ts" "packages/docs/tsconfig.test.json" "packages/mini/src/tests/index.test.ts" "packages/resolution/attw.test.ts" "packages/treeshake/bundle-size.test.ts" "packages/treeshake/default-locale.test.ts" "packages/treeshake/locale-treeshake.test.ts" "packages/zod/src/v3/tests/Mocker.ts" "packages/zod/src/v3/tests/all-errors.test.ts" "packages/zod/src/v3/tests/anyunknown.test.ts" "packages/zod/src/v3/tests/array.test.ts" "packages/zod/src/v3/tests/async-parsing.test.ts" "packages/zod/src/v3/tests/async-refinements.test.ts" "packages/zod/src/v3/tests/base.test.ts" "packages/zod/src/v3/tests/bigint.test.ts" "packages/zod/src/v3/tests/branded.test.ts" "packages/zod/src/v3/tests/catch.test.ts" "packages/zod/src/v3/tests/coerce.test.ts" "packages/zod/src/v3/tests/complex.test.ts" "packages/zod/src/v3/tests/custom.test.ts" "packages/zod/src/v3/tests/date.test.ts" "packages/zod/src/v3/tests/deepmasking.test.ts" "packages/zod/src/v3/tests/default.test.ts" "packages/zod/src/v3/tests/description.test.ts" "packages/zod/src/v3/tests/discriminated-unions.test.ts" "packages/zod/src/v3/tests/enum.test.ts" "packages/zod/src/v3/tests/error.test.ts" "packages/zod/src/v3/tests/firstparty.test.ts" "packages/zod/src/v3/tests/firstpartyschematypes.test.ts" "packages/zod/src/v3/tests/function.test.ts" "packages/zod/src/v3/tests/generics.test.ts" "packages/zod/src/v3/tests/instanceof.test.ts" "packages/zod/src/v3/tests/intersection.test.ts" "packages/zod/src/v3/tests/language-server.source.ts" "packages/zod/src/v3/tests/language-server.test.ts" "packages/zod/src/v3/tests/literal.test.ts" "packages/zod/src/v3/tests/map.test.ts" "packages/zod/src/v3/tests/masking.test.ts" "packages/zod/src/v3/tests/mocker.test.ts" "packages/zod/src/v3/tests/nan.test.ts" "packages/zod/src/v3/tests/nativeEnum.test.ts" "packages/zod/src/v3/tests/nullable.test.ts" "packages/zod/src/v3/tests/number.test.ts" "packages/zod/src/v3/tests/object-augmentation.test.ts"; do
  [ -n "$p2p" ] || continue
  if ! pnpm exec vitest run "$p2p"; then P2P_FAILED=1; break; fi
done

if [ "$P2P_FAILED" -ne 0 ]; then
  echo "0.0" > /logs/verifier/reward.txt
  exit 0
fi

F2P_TOTAL=0
F2P_PASSED=0
for f2p in "packages/zod/src/__tests__/external.feature.test.ts"; do
  [ -n "$f2p" ] || continue
  F2P_TOTAL=$((F2P_TOTAL + 1))
  if pnpm exec vitest run "$f2p"; then F2P_PASSED=$((F2P_PASSED + 1)); fi
done

if [ "$F2P_TOTAL" -eq 0 ]; then
  echo "0.0" > /logs/verifier/reward.txt
elif [ "$F2P_PASSED" -eq "$F2P_TOTAL" ]; then
  echo "1.0" > /logs/verifier/reward.txt
else
  awk -v p="$F2P_PASSED" -v t="$F2P_TOTAL" 'BEGIN { printf "%.4f\n", p / t }' > /logs/verifier/reward.txt
fi
