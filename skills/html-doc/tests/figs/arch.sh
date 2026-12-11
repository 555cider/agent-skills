# :::arch, sourced by tests/run.sh (helpers: doc, build, expect_error, expect_markup, expect_warning, expect_clean).

arch_small=':::arch[녹음 처리 구성]
+++ 화면 | 회의실 앱
+++ 서버 | API 서버:chg, 작업 큐:new
+++ 저장 | 회의 표, 초안 표:del
- 회의실 앱 -> API 서버 | 녹음 업로드
- API 서버 -> 작업 큐 | new
- API 서버 -> 회의 표 | 회의 정보
- 작업 큐 -> 회의 표 | 결과 저장 | new
- API 서버 -> 초안 표
- 작업 큐 -> 회의실 앱 | 완료 알림 | new
:::'
printf '%s\n' "$arch_small" | doc arch
expect_markup "arch draws one box per name" arch 'class="ar-box' 5
expect_markup "arch draws one band per layer" arch 'class="ar-band"' 3
expect_markup "arch marks a deleted box" arch 'class="ar-box m-del"' 1
expect_markup "arch draws an edge into a deleted box as deleted" arch '<path class="m-del"' 1
expect_markup "arch draws one line per edge" arch 'data-e=' 6
expect_markup "arch joins same-layer neighbours side to side" arch 'class="ar-tip r m-new"' 1
expect_markup "arch points an upward edge into the bottom of its target" arch 'class="ar-tip u m-new"' 1
expect_markup "arch places every label" arch 'class="ar-lb' 4
expect_markup "arch small input has no crossing" arch 'data-crossings="0"' 1
expect_markup "arch legend lists the marks used" arch '<span class="lg m-del">' 1
expect_markup "arch phone list has one group per layer" arch 'class="ar-ll"' 3
expect_markup "arch phone list names each call" arch '<span>API 서버</span><small>녹음 업로드</small>' 1

printf ':::arch\n+++ 위 | 가, 나\n+++ 아래 | 다, 라\n- 가 -> 라\n- 나 -> 다\n:::\n' | doc arch-auto
expect_markup "arch reorders a layer to remove a crossing" arch-auto 'data-crossings="0" data-crossings-as-written="1"' 1
printf ':::arch{order=fixed}\n+++ 위 | 가, 나\n+++ 아래 | 다, 라\n- 가 -> 라\n- 나 -> 다\n:::\n' | doc arch-fixed
expect_markup "arch order=fixed keeps the written order" arch-fixed 'data-crossings="1" data-crossings-as-written="1"' 1
expect_clean "arch order=fixed still routes clear of other lines" arch-fixed
expect_markup "arch without marks has no legend" arch-fixed '<div class="legend">' 0

printf ':::arch\n+++ 위 | 가, 나:del\n+++ 아래 | 다\n- 가 -> 다\n- 나 -> 다\n:::\n' | doc arch-one-mark
expect_markup "arch with one mark still gets a legend (boxes carry no mark name)" arch-one-mark '<span class="lg m-del">' 1

printf ':::arch\n+++ 위 | 가\n+++ 가운데 | 나, 다\n+++ 아래 | 라\n- 가 -> 라 | 건너뜀\n- 라 -> 가 | 응답\n- 나 <-> 다\n- 가 -> 나, 다\n:::\n' | doc arch-kinds
expect_markup "arch draws skip-layer, upward and multi-target edges" arch-kinds 'data-e=' 5
expect_markup "arch draws both heads of a two-way edge" arch-kinds 'class="ar-tip' 6
expect_markup "arch lists a two-way edge with its own icon" arch-kinds '<path d="M4 8h15"/>' 1
expect_clean "arch skip-layer and upward edges route clear" arch-kinds

printf ':::arch\n+++ 위 | 가\n+++ 아래 | 나\n- 가 -> 없음\n:::\n' | doc arch-unknown
expect_error arch-unknown ":::arch edge '가 -> 없음': no box named '없음'"
printf ':::arch\n+++ 위 | 가, 나\n+++ 아래 | 가\n:::\n' | doc arch-dup
expect_error arch-dup ":::arch box '가' appears twice (layers '위' and '아래')"
printf ':::arch\n+++ 위 | 가\n+++ 빈 층\n:::\n' | doc arch-empty
expect_error arch-empty ":::arch layer '빈 층' has no boxes"
printf ':::arch\n+++ 위 | 가\n+++ 빈 층 |\n:::\n' | doc arch-empty-bar
expect_error arch-empty-bar ":::arch layer '빈 층' has no boxes"
printf ':::arch\n+++ 위 | 가\n+++ 위 | 나\n:::\n' | doc arch-dup-layer
expect_error arch-dup-layer ":::arch layer '위' is listed twice"
printf ':::arch\n+++ 위 | 가\n그냥 문장\n:::\n' | doc arch-line
expect_error arch-line ":::arch lines are"
printf ':::arch\n+++ 위 | 가:gone\n:::\n' | doc arch-box-mark
expect_error arch-box-mark "arch box mark 'gone' is not one of"
printf ':::arch\n+++ 위 | 가, 나\n- 가 -> 나 | 설명 | gone\n:::\n' | doc arch-edge-mark
expect_error arch-edge-mark "arch edge mark 'gone' is not one of"
printf ':::arch\n+++ 위 | 가, 나\n- 가 -> 가\n:::\n' | doc arch-self
expect_error arch-self ":::arch edge '가 -> 가' points at its own box"
printf ':::arch\n+++ 위 | 가, 나\n- 가 --> 나\n:::\n' | doc arch-dashed
expect_error arch-dashed ":::arch arrow '-->' in '가 --> 나'"
printf ':::arch{order=free}\n+++ 위 | 가\n:::\n' | doc arch-order
expect_error arch-order ":::arch order 'free' is not auto or fixed"
printf ':::arch\n- 가 -> 나\n:::\n' | doc arch-none
expect_error arch-none ":::arch needs '+++ 층 | 상자, 상자:mark' lines"
printf ':::arch\n+++ 위 | 가, 나\n- 가 -> 나 | 설명 | new | 더\n:::\n' | doc arch-fields
expect_error arch-fields ":::arch edge '가 -> 나' has 4 fields"

printf ':::arch\n+++ 위 | 가, 나:del\n- 가 -> 나 | new\n:::\n' | doc arch-new-to-del
expect_warning arch-new-to-del ":::arch edge '가 -> 나' is marked new but box '나' is deleted"
printf ':::arch\n+++ 위 | 회의록요약작업자, 화자분리작업자, 보고서작성작업자, 전사작업자서버, 파일저장작업자\n:::\n' | doc arch-wide
expect_warning arch-wide ":::arch box '회의록요약작업자' does not fit 5 boxes in a row"
printf ':::arch\n+++ 위 | 가, 나, 다, 라\n+++ 아래 | 마, 바, 사, 아\n- 가 -> 마 | 회의 녹음 파일 업로드 요청\n- 나 -> 바 | 회의 녹음 파일 업로드 요청\n- 다 -> 사 | 회의 녹음 파일 업로드 요청\n:::\n' | doc arch-crowded
expect_warning arch-crowded ":::arch label '회의 녹음 파일 업로드 요청' has no free spot"
{ printf ':::arch\n+++ 위 | 가, 나, 다\n+++ 아래 | 라, 마, 바\n'; i=0; while [ "$i" -lt 9 ]; do printf -- '- 가 -> 라\n'; i=$((i + 1)); done; printf ':::\n'; } | doc arch-fan
expect_warning arch-fan ":::arch box '가' has 9 lines on one side"

printf ':::arch\n+++ 위 | 가\n- 가 -> 나 | 라벨은 new 가 아님 |\n:::\n' | doc arch-label-new
expect_error arch-label-new ":::arch edge '가 -> 나': no box named '나'"

node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$node_major" -ge 22 ] 2>/dev/null; then
  sed 's/^date: \(.*\)$/date: \1\ntoc: on/' "$HERE/figs/arch.md" >"$WORK/arch-sample.md"
  build arch-sample --strict
  node "$HERE/figs/arch-layout.mjs" "$WORK/arch-sample.html" "$WORK/arch.html" "$WORK/arch-kinds.html" >"$WORK/arch-layout.log" 2>&1
  ec=$?
  if [ "$ec" = 2 ]; then printf 'SKIP  arch-layout.mjs: Chrome/Edge not found\n'; else
  check "arch layout in Chrome: nothing overlaps, spills or splits (981, 1280, 1920, print, 390)" "$ec" "$(tr '\n' '|' <"$WORK/arch-layout.log" | head -c 600)"
  fi
else
  printf 'SKIP  arch-layout.mjs: Node 22+ not found\n'
fi
