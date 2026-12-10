# :::tree

What is the whole made of, and what does each part hold? A hierarchy or composition:
a system and its parts, a form and its sections, a product and its features.

```
:::tree[회의 보고서 양식 구성]
- 회의 보고서 | 회의 1건에 1부
  - 머리말 | 회의명·일시·장소·참석자
  - 안건별 정리 | 안건마다 반복
    - 할 일 | 담당·내용·기한
  - 화자별 발언 | 발언 수·발언 시간 | new
  - 초안 메모 칸 | 쓰는 사람이 없어 뺌 | del
:::
```

A nested list, one item per line: `이름 | 설명 | mark`, the last two optional. Indent a
child under its parent (2 spaces per level, as in Markdown lists); siblings line up at
the same indent. Branches may stop at different depths, and several top-level items
draw as several trees.

Each depth is a column, connected by elbow lines, and a parent sits level with the middle
of its children. Columns take the width of their content. Where the column is too
narrow for every level side by side (and always on phones), the tree reads as an
indented list with guide lines. A tree too wide to draw as columns at any width is a
build warning and shows as the list.

A mark (`keep` `chg` `new` `del` `ask` `hold`) styles the box and its incoming line and
adds a small label; two kinds or more get a legend.
