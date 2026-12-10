# :::tree, sourced by tests/run.sh (uses doc, build, expect_error, expect_markup, expect_warning).

printf ':::tree[구성]\n- 보고서 | 1부\n  - 머리말 | 일시\n  - 안건 | 반복\n    - 할 일 | 담당 | new\n  - 부록\n:::\n' | doc tree
expect_markup "tree draws each item as a box and as a list row" tree '<div class="tr-box">' 10
expect_markup "tree spans the root over every leaf row" tree 'style="grid-area:1/1/4/2"' 1
expect_markup "tree puts a child in the next column" tree 'style="grid-area:2/3/3/4"' 1
expect_markup "tree marks the first and last sibling for the connector" tree '<div class="tr-n first"' 1
expect_markup "tree marks a parent for its outgoing connector" tree '<div class="tr-n has"' 1
expect_markup "tree marks an only child" tree '<div class="tr-n only m-new"' 1
expect_markup "tree list row carries the guides of its ancestors" tree '<li class="m-new"><i class="g v"></i><i class="g l"></i>' 1
expect_markup "tree mark shows a label" tree '<em class="pill">신규</em>' 2
expect_markup "tree switches to the list below its width" tree '<div class="tr tr-at-' 1
expect_markup "tree with one mark has no legend" tree '<div class="legend">' 0

printf ':::tree\n- 녹음\n  - 조각 | | chg\n- 전사\n  - 인식 | | del\n:::\n' | doc tree-roots
expect_markup "tree takes several roots" tree-roots '<div class="tr-n root has"' 2
expect_markup "tree with two marks gets a legend" tree-roots '<span class="lg m-' 2

printf ':::tree\n- 가\n  - 나\n    - 다\n      - 라\n        - 마\n          - 바\n            - 사\n              - 아\n:::\n' | doc tree-wide
expect_warning tree-wide ":::tree '가' is too wide to draw as columns"
expect_markup "a tree too wide for columns is a list at every width" tree-wide '<div class="tr tr-list-only">' 1

printf ':::tree\n- 보고서\n머리말\n:::\n' | doc tree-plain
expect_error tree-plain ":::tree lines are '- 이름 | 설명 | mark?'"

printf ':::tree\n- 보고서\n    - 머리말\n  - 안건\n:::\n' | doc tree-indent
expect_error tree-indent ":::tree item '안건' is indented to no earlier level"

printf ':::tree\n  - 보고서\n    - 머리말\n- 부록\n:::\n' | doc tree-outdent
expect_error tree-outdent ":::tree item '부록' is indented to no earlier level"

printf ':::tree\n- 보고서 | 1부 | new | 더\n- 부록\n:::\n' | doc tree-fields
expect_error tree-fields ":::tree item '보고서' has 4 fields"

printf ':::tree\n- 보고서\n  - | 일시\n:::\n' | doc tree-noname
expect_error tree-noname ":::tree item with no name: '- | 일시'"

printf ':::tree\n:::\n' | doc tree-empty
expect_error tree-empty ":::tree needs '- 이름 | 설명 | mark?' lines"

printf ':::tree\n- 보고서 | 1부\n:::\n' | doc tree-one
expect_error tree-one ":::tree needs at least two items"

printf ':::tree\n- 보고서\n  - 머리말 | 일시 | gone\n:::\n' | doc tree-mark
expect_error tree-mark "tree mark 'gone' is not one of"
