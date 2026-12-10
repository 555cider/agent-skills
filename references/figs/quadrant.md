# :::quadrant

```
:::quadrant[기능 후보 우선순위]{x="구현 비용" y="사용자 가치"}
= 바로 착수 | 계획 후 착수 | 여유 있을 때 | 보류
- 할 일 자동 추출 | 0.28 0.82 | new
- 실시간 자막 | 0.88 0.58 | ask
- 음성 검색 | 0.58 0.34
:::
```
2×2 positioning chart: where each candidate sits on two criteria, and which quadrant
it falls in.

- `x="…"` and `y="…"` name the axes (required; quote names with spaces). Ends read
  낮음 → 높음 by default; `x="발생 가능성|드묾|잦음"` sets them. The x ends sit under
  the plot's corners, the y ends beside its top and bottom, and the y name runs up
  the middle of the axis.
- `= 왼쪽 위 | 오른쪽 위 | 왼쪽 아래 | 오른쪽 아래` names the quadrants (optional,
  all four). Each name sits in its cell's outer corner, or another corner of that
  cell when a point is there.
- `- 이름 | x y | mark?` places a point; `x` and `y` run from 0 to 1 (0 0 is bottom
  left). A value of exactly 0.5 belongs to the right or upper quadrant. The mark
  (`keep` `chg` `new` `del` `ask` `hold`) styles the point and adds a legend.

Labels never overlap each other, the points or the quadrant names, and stay inside
their point's quadrant, at every desktop and print width. Each label takes the
first free spot in this order: right of the point, left, below, above, the four
diagonals, then the same spots one and two lines further out. A label whose edge is more than 12px
from its point's centre (below, above or further out) gets a thin grey leader line
to the point, and no leader may cross another label. When none is free
the point shows its number instead and the name is listed under the chart.

On a phone every point shows its number and the names are listed under the chart in
four groups laid out like the quadrants. In slides the chart is 300px tall.

Errors: missing axis name, unquoted axis name with a space, a value outside 0–1 or
not a number, an `=` line without four names, an unknown mark, any other line.
Warnings: labels or numbers that still overlap (a pile of points on one spot at a
plot edge), a quadrant name too long for its corner.
