# :::metro

Which steps do two or three variants share, and where does each go its own way? A
pipeline that several kinds pass through (fire and sanitary fixtures, web and Android
builds), drawn as a route map: one trunk of shared stops and side branches per line.

```
:::metro[소방·위생기구의 공통 인식 흐름]
- DWG 변환 | 선·글자·블록
- 이름 사전 | 두 설비의 이름 표를 한 형식으로 | chg
- 소방
  - 검출 | RF-DETR-Seg, 7종의 자리
- 위생기구
  - 모양 분류 | 위생기구 분류기
  - 주변 근거 | 화장실 글자가 4 m 안
- 같은 블록 모두 적용
- 소방
  - 속성 기본값 | 감지기 종별 | new
- 내보내기 | 에디터·IFC
:::
```

A top-level item is a shared stop, `단계 | 설명 | mark`, the last two optional. A
top-level item with stops nested under it is a line's own branch: the item is the line
name alone, its children are that line's stops in order, one level deep. Branches next
to each other run side by side; a line not named there stays on the trunk. A line
branches at most once between two shared stops.

Lines are the branch names in order of first appearance, 2 or 3 of them, each with its
own colour. The first branches to the left with its labels on the left, the others to
the right. A line that never branches is not a line: one sequence of steps is a
`:::flow`.

Above the map, one chip per line highlights it and fades the others, in the map and in
the list. A mark adds a small label to the stop; `new`, `del`, `ask` and `hold`, which
say whether the stop exists yet, draw its marker dashed. Two kinds or more get a
legend.

Where the column is narrower than the map (and always on phones), it reads as a list:
shared stops on a rail, each branch as an indented block in its line's colour. A map
too wide for any column is a build warning and shows as the list.

With three lines, the middle one crosses the third where it branches while the third
stays on the trunk; order the lines so the one that branches alone comes first or last.
