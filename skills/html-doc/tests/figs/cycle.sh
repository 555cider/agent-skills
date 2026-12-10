# :::cycle, sourced by tests/run.sh (uses doc, build, expect_error, expect_markup, expect_warning).

printf ':::cycle[순환]\n한 바퀴\n- 전사 | 문장\n- 교정 | 이름 | new\n- 사전 | 반영\n:::\n' | doc cycle
expect_markup "cycle draws one box per step" cycle '<div class="cy-n' 3
expect_markup "cycle draws one arc per step" cycle '"M' 3
expect_markup "cycle draws one arrowhead per arc" cycle '<i class="cy-ar' 3
expect_markup "cycle colours the arcs into and out of a new step" cycle '<path class="m-new"' 2
expect_markup "cycle numbers the steps in the list" cycle '<i class="cy-no">' 6
expect_markup "cycle puts the plain line in the centre" cycle '<p class="cy-c"' 1
expect_markup "cycle repeats the centre note over the list" cycle '<p class="cy-note">' 1
expect_markup "cycle list ends with the way back to step 1" cycle '1 전사로 돌아감' 1
expect_markup "cycle switches to the list below its width" cycle '<div class="cy cy-at-' 1

printf ':::cycle\n- 회의 녹음\n- 교정 | | chg\n- 사전\n:::\n' | doc cycle-josa
expect_markup "cycle way back takes 으로 after a final consonant" cycle-josa '1 회의 녹음으로 돌아감' 1
expect_markup "a changed step keeps its arcs plain" cycle-josa '<path class="m-chg"' 0
expect_markup "cycle without a note has no centre" cycle-josa '<p class="cy-c"' 0

printf ':::cycle\n- 확인 메일\n- 교정\n- 사전\n:::\n' | doc cycle-josa-l
expect_markup "cycle way back takes 로 after ㄹ" cycle-josa-l '1 확인 메일로 돌아감' 1

printf ':::cycle\n- PDF\n- 교정\n- 사전\n:::\n' | doc cycle-josa-latin
expect_markup "cycle way back takes (으)로 after a Latin word" cycle-josa-latin '1 PDF(으)로 돌아감' 1

{
  printf ':::cycle\n'
  for s in 1 2 3 4 5 6 7 8; do printf -- '- 회의록자동작성시스템전체구성도와화자분리%s단계\n' "$s"; done
  printf ':::\n'
} | doc cycle-wide
expect_warning cycle-wide ":::cycle '회의록자동작성시스템전체구성도와화자분리1단계' is too wide to draw as a loop"
expect_markup "a cycle too wide for the loop is a list at every width" cycle-wide '<div class="cy cy-list-only">' 1

printf ':::cycle\n한 바퀴\n- 전사\n두 바퀴\n- 교정\n- 사전\n:::\n' | doc cycle-notes
expect_error cycle-notes ":::cycle takes one plain line for the centre note; '두 바퀴' is a second"

printf ':::cycle\n- 전사\n  - 인식\n- 교정\n- 사전\n:::\n' | doc cycle-nested
expect_error cycle-nested ":::cycle steps are one flat list; '인식' is nested"

printf ':::cycle\n- 전사\n- 교정\n:::\n' | doc cycle-two
expect_error cycle-two ":::cycle needs 3 to 8 steps, got 2; two steps that alternate read better as :::flow"

printf ':::cycle\n- 1\n- 2\n- 3\n- 4\n- 5\n- 6\n- 7\n- 8\n- 9\n:::\n' | doc cycle-nine
expect_error cycle-nine ":::cycle needs 3 to 8 steps, got 9"

printf ':::cycle\n- 전사 | 문장 | new | 더\n- 교정\n- 사전\n:::\n' | doc cycle-fields
expect_error cycle-fields ":::cycle step '전사' has 4 fields"

printf ':::cycle\n- 전사\n- | 이름\n- 사전\n:::\n' | doc cycle-noname
expect_error cycle-noname ":::cycle step with no name: '- | 이름'"

printf ':::cycle\n- 전사\n- 교정 | 이름 | gone\n- 사전\n:::\n' | doc cycle-mark
expect_error cycle-mark "cycle mark 'gone' is not one of"
