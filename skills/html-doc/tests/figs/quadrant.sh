# :::quadrant, sourced by tests/run.sh

cat <<'EOF' | doc quadrant
:::quadrant[기능 후보]{x="구현 비용" y="사용자 가치"}
= 바로 착수 | 계획 후 착수 | 여유 있을 때 | 보류
- 할 일 자동 추출 | 0.28 0.82 | new
- 실시간 자막 | 0.88 0.58 | ask
- 음성 검색 | 0.58 0.34
:::
EOF
expect_markup "quadrant: one point per item" quadrant 'class="qd-pt' 3
expect_markup "quadrant: point placed by its values" quadrant 'style="left:28.00%;top:18.00%"' 1
expect_markup "quadrant: label right of the point first" quadrant 'style="--l:calc(28.00% + 9px)' 1
expect_markup "quadrant: label left when the right side leaves the cell" quadrant 'style="--l:calc(88.00% - 9px);--t:176px;--x:-100%' 1
expect_markup "quadrant: four quadrant names" quadrant 'class="qd-nm q' 4
expect_markup "quadrant: name in the outer corner" quadrant 'class="qd-nm q4" style="--l:calc(100.00% - 10px)' 1
expect_markup "quadrant: mark colours the point" quadrant 'class="qd-pt m-new"' 1
expect_markup "quadrant: legend lists the marks used" quadrant '<span class="lg m-ask">' 1
expect_markup "quadrant: phone key has a group per quadrant" quadrant 'class="qd-g"' 4
expect_markup "quadrant: empty quadrant says so in the key" quadrant '<p>없음</p>' 1
expect_markup "quadrant: numbers follow quadrant reading order" quadrant '<span class="n">3</span><span>음성 검색</span>' 1
expect_markup "quadrant: no fallback numbers when labels fit" quadrant 'has-fb' 0

cat <<'EOF' | doc quadrant-same
:::quadrant{x="구현 비용" y="사용자 가치"}
- 회의실 예약 연동 | 0.25 0.7
- 녹음 파일 업로드 | 0.25 0.7
:::
EOF
expect_markup "quadrant: two items on one spot, first label right" quadrant-same 'style="--l:calc(25.00% + 9px)' 1
expect_markup "quadrant: two items on one spot, second label left" quadrant-same 'style="--l:calc(25.00% - 9px)' 1
expect_markup "quadrant: key heading from the axes when there are no names" quadrant-same '<b>사용자 가치 높음 · 구현 비용 낮음</b>' 1

{
  printf ':::quadrant{x="구현 비용" y="사용자 가치"}\n'
  for i in 1 2 3 4; do printf -- '- 회의록 화자 이름 자동 지정 %d | 0.1 0.04\n' "$i"; done
  printf ':::\n'
} | doc quadrant-crowd
expect_markup "quadrant: crowded edge falls back to a number" quadrant-crowd 'class="qd-lb fb"' 1
expect_markup "quadrant: the number's name is listed under the plot" quadrant-crowd '<li class="fb">' 1
expect_markup "quadrant: figure shows the key on wide screens" quadrant-crowd 'fig-quadrant has-fb' 1

{
  printf ':::quadrant{x="구현 비용" y="사용자 가치"}\n'
  i=1
  while [ "$i" -le 12 ]; do printf -- '- 회의록 화자 이름 자동 지정 %d | 0 0\n' "$i"; i=$((i + 1)); done
  printf ':::\n'
} | doc quadrant-pile
expect_warning quadrant-pile ":::quadrant labels overlap on a wide screen"

printf ':::quadrant{x="비용" y="가치"}\n= 사용자 가치가 높고 비용이 낮아 바로 착수할 기능 | 나 | 다 | 라\n- 가 | 0.2 0.8\n:::\n' | doc quadrant-long-name
expect_warning quadrant-long-name ":::quadrant name '사용자 가치가 높고 비용이 낮아 바로 착수할 기능' does not fit its corner"

printf ':::quadrant{y="사용자 가치"}\n- 가 | 0.2 0.3\n:::\n' | doc quadrant-no-x
expect_error quadrant-no-x ':::quadrant needs x="…" axis name'
printf ':::quadrant{x=구현 비용 y=사용자 가치}\n- 가 | 0.2 0.3\n:::\n' | doc quadrant-unquoted
expect_error quadrant-unquoted ":::quadrant: stray words '비용 가치' in {…}"
printf ':::quadrant{x="비용" y="가치"}\n- 가 | 1.2 0.5\n:::\n' | doc quadrant-range
expect_error quadrant-range ":::quadrant item '가' value 1.2 is outside 0–1"
printf ':::quadrant{x="비용" y="가치"}\n- 가 | 0.5 -0.1\n:::\n' | doc quadrant-negative
expect_error quadrant-negative ":::quadrant item '가' value -0.1 is outside 0–1"
printf ':::quadrant{x="비용" y="가치"}\n- 가 | 높음 0.5\n:::\n' | doc quadrant-nan
expect_error quadrant-nan ":::quadrant item '가' needs two numbers 'x y' between 0 and 1"
printf ':::quadrant{x="비용" y="가치"}\n= 가 | 나 | 다\n- 가 | 0.2 0.3\n:::\n' | doc quadrant-names
expect_error quadrant-names ":::quadrant '=' line needs four quadrant names"
printf ':::quadrant{x="비용" y="가치"}\n- 가 | 0.2 0.3\n그 밖의 줄\n:::\n' | doc quadrant-stray-line
expect_error quadrant-stray-line ":::quadrant lines are '- 이름 | x y | mark?'"
printf ':::quadrant{x="비용" y="가치"}\n:::\n' | doc quadrant-empty
expect_error quadrant-empty ":::quadrant needs '- 이름 | x y' lines"
printf ':::quadrant{x="비용" y="가치"}\n- 가 | 0.2 0.3 | gone\n:::\n' | doc quadrant-mark
expect_error quadrant-mark "quadrant mark 'gone' is not one of"

cat <<'EOF2' | doc quadrant-three
:::quadrant{x="구현 비용" y="발생 빈도|드묾|매우 잦음"}
- 회의실 예약 연동 | 0.25 0.7
- 녹음 파일 업로드 | 0.25 0.7
- 용어 사전 공유 | 0.25 0.7
:::
EOF2
expect_markup "quadrant: a label set away from its point gets a leader line" quadrant-three 'class="qd-ld"' 1
expect_markup "quadrant: labels beside their point get no leader" quadrant-same 'class="qd-ld"' 0
expect_markup "quadrant: y ends read top to bottom beside the rotated axis name" quadrant-three '<div class="qd-y"><span>매우 잦음</span><b>발생 빈도</b><span>드묾</span></div>' 1
expect_markup "quadrant: y axis column fits its longest end" quadrant-three 'style="--yw:55px"' 1
