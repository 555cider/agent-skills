# :::arch, architecture diagram

Components as boxes in named layers, arrows for calls or data, and change marks on both, so
one figure shows the system before and after a change.

```
:::arch[회의록 시스템 구성]{order=fixed}
+++ 사용 화면 | 회의실 앱, 웹 보고서, 관리 화면:new
+++ API 서버 | API 서버:chg, 작업 큐:new
+++ 작업자 | 전사 작업자:chg, 화자 분리 작업자:new, 보고서 작성기:new
+++ 저장소 | 회의 표, 전사 표:new, 파일 저장소, 양식 엔진:del
- 회의실 앱 -> API 서버 | 녹음 업로드
- API 서버 -> 작업 큐 | 작업 등록 | new
- 작업 큐 -> 전사 작업자, 화자 분리 작업자, 보고서 작성기 | new
- API 서버 -> 회의 표 | 회의 정보
- 보고서 작성기 <-> 전사 표 | new
- 보고서 작성기 -> API 서버 | 완료 | new
:::
```

- `+++ 층 이름 | 상자, 상자:mark` is one layer, top to bottom in the order written. Boxes are
  comma-separated; `:mark` after a name is its change mark. Box names are unique across the
  figure; a name cannot hold a comma or `|`, and cannot end in `:` plus lowercase letters (`DB:main` reads as a mark).
- `- 출발 -> 도착 | 설명 | mark` is one arrow. Several targets (`-> 가, 나`) make one arrow
  each with the same label and mark. `<->` draws heads at both ends. Both fields are optional;
  a lone field that is a mark name (`| new`) is the mark, anything else is the label. Write
  `| new |` for a label that reads `new`.
- An arrow may go down, skip layers, stay in its layer or go up (a response). Lines are
  solid; `-->` is an error because a dashed line already means `del`.
- Marks are the shared ones (`keep` `chg` `new` `del` `ask` `hold`). A deleted box is dashed
  with its name struck through; an unmarked arrow touching it is drawn deleted too. The legend
  lists the marks used.
- `{order=fixed}` keeps the boxes of each layer in the written order. Without it the order
  may change, but only when that strictly lowers the number of crossing lines; on a tie the
  written order stays.
- Phones and any column narrower than 600px show a list instead: each layer, its boxes, and
  under each box what it calls. Print keeps the drawing.

How it is drawn: boxes sit on a shared column grid, layers with fewer boxes shift toward the
boxes they connect to. Lines are orthogonal: they leave the bottom of a box and enter the
top of the next (upward arrows the other way), turn in the gap between layers on separate
tracks ordered to cross as little as possible, and pass other layers in free gaps or at the
sides. Neighbours in a layer connect side to side; other same-layer arrows loop through the
gap below (above, for the first layer). A label sits next to its own line.

Warnings (`--strict` fails): a box name that does not fit its column (about five boxes per
layer at most, fewer with long words), a name needing more than three lines, more lines on
one box side than can be kept apart, a label with no free spot near its line (shorten it or
drop it), a layer name too long for its column, an arrow marked `keep`, `chg` or `new` that
touches a deleted box, and any line the router could not keep clear.

Errors: a line that is neither a layer nor an arrow, a layer without boxes, a box or layer
listed twice, an arrow to an unknown box or to its own box, an unknown mark, an `order` other
than `auto` or `fixed`, more than three fields on an arrow.
