# :::metro, sourced by tests/run.sh (uses doc, build, expect_error, expect_markup, expect_warning).

printf ':::metro[흐름]\n- 변환 | 선\n- 사전 | | chg\n- 소방\n  - 검출\n- 위생\n  - 분류\n  - 근거 | | new\n- 적용\n- 소방\n  - 기본값\n- 내보내기\n:::\n' | doc metro
expect_markup "metro draws one path per line" metro '<path class="ln l' 2
expect_markup "metro draws a capsule per shared stop" metro '<rect class="cap' 4
expect_markup "metro draws a dot per branch stop" metro '<circle class="dot' 4
expect_markup "metro dashes a stop that does not exist yet" metro '<circle class="dot l2 dash m-new"' 1
expect_markup "metro puts the first line's labels on the left" metro 'class="mt-lb l1 lt"' 2
expect_markup "metro offers one chip per line and one for all" metro '<input type="radio" name="mt1"' 3
expect_markup "metro checks the all chip first" metro 'class="o0" checked' 1
expect_markup "metro list holds one block per branch" metro '<div class="mt-br l' 3
expect_markup "metro switches to the list below its width" metro '<div class="mt mt-at-' 1
expect_markup "metro with two marks gets a legend" metro '<span class="lg m-' 2

printf ':::metro\n- 시작\n- 가\n  - 일\n- 나\n  - 이\n- 다\n  - 삼\n- 끝\n:::\n\n:::metro\n- 시작\n- 가\n  - 일\n- 나\n  - 이\n- 끝\n:::\n' | doc metro-three
expect_markup "metro draws three lines" metro-three '<path class="ln l3"' 1
expect_markup "two metro figures get their own chip groups" metro-three '<input type="radio" name="mt2"' 3

printf ':::metro\n- 시작\n- 가\n  - 일\n- 끝\n:::\n' | doc metro-one
expect_error metro-one ":::metro needs 2 or 3 lines, got 1"

printf ':::metro\n- 시작\n- 중간\n- 끝\n:::\n' | doc metro-flat
expect_error metro-flat ":::metro needs a line with its own stops nested under its name"

printf ':::metro\n- 시작\n- 가\n  - 일\n- 가\n  - 이\n- 나\n  - 삼\n- 끝\n:::\n' | doc metro-twice
expect_error metro-twice ":::metro line '가' branches twice in a row"

printf ':::metro\n- 시작\n- 가 | 설명\n  - 일\n- 나\n  - 이\n:::\n' | doc metro-linefields
expect_error metro-linefields ":::metro line '가' takes only its name"

printf ':::metro\n- 시작\n- 가\n  - 일\n    - 깊이\n- 나\n  - 이\n:::\n' | doc metro-deep
expect_error metro-deep ":::metro branch '가' nests deeper than one level"

printf ':::metro\n그냥 글\n- 가\n  - 일\n- 나\n  - 이\n:::\n' | doc metro-plain
expect_error metro-plain ":::metro takes list lines only; '그냥 글' is not one"

printf ':::metro\n- 시작 | 설명 | new | 더\n- 가\n  - 일\n- 나\n  - 이\n:::\n' | doc metro-fields
expect_error metro-fields ":::metro stop '시작' has 4 fields"

printf ':::metro\n- 시작\n- 가\n  - 일 | | gone\n- 나\n  - 이\n:::\n' | doc metro-mark
expect_error metro-mark "metro mark 'gone' is not one of"

printf ':::metro\n- 시작\n- 가\n  - 하나\n- 나\n  - 둘\n  - 셋\n:::\n' | doc metro-tail
build metro-tail; markup metro-tail
grep -o '<path class="ln l1" d="[^"]*"' "$WORK/metro-tail.body" | grep -qE 'L[0-9.]+ ([0-9.]+)"$' &&
  [ "$(grep -o '<path class="ln l1" d="[^"]*"' "$WORK/metro-tail.body" | sed -E 's/.*L[0-9.]+ ([0-9.]+)"$/\1/')" = \
    "$(grep -o '<circle class="dot l1" cx="[0-9.]*" cy="[0-9.]*"' "$WORK/metro-tail.body" | sed -E 's/.*cy="([0-9.]+)"/\1/')" ]
check "a line in a final branch ends at its own last stop" $? "$(grep -o '<path class="ln l1" d="[^"]*"' "$WORK/metro-tail.body")"
