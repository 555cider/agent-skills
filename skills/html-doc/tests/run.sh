#!/usr/bin/env bash
# Deterministic checks for html-doc: prompt contract, build.py errors, warnings and
# components, then the browser suites when Node 22+ is present.
# Runs on macOS /bin/bash 3.2 and Git Bash.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$HERE/.."
SKILL="$ROOT/SKILL.md"
YAML="$ROOT/agents/openai.yaml"
BUILD="$ROOT/scripts/build.py"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/html-doc-tests.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

PASS=0
FAIL=0
check() {
  if [ "$2" = 0 ]; then PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"
  else FAIL=$((FAIL + 1)); printf 'FAIL  %s\n        %s\n' "$1" "$3"; fi
}

# The python3 on a fresh Windows is a Store stub that exits non-zero.
if python3 -c 'import sys' >/dev/null 2>&1; then PY=python3
elif python -c 'import sys' >/dev/null 2>&1; then PY=python
else printf 'FAIL  python 3 not found\n'; exit 1; fi

b="$(awk 'f { print } NR > 1 && $0 == "---" && !f { f = 1 }' "$SKILL")"

body_lines="$(printf '%s\n' "$b" | wc -l | tr -d ' ')"
[ "$body_lines" -le 130 ]; check "body is at most 130 lines" $? "got $body_lines"

missing=""
for ref in $(printf '%s\n' "$b" | grep -oE '`[a-z0-9-]+:[a-z0-9-]+`' | tr -d '`' | sort -u); do
  [ -d "$ROOT/../${ref#*:}" ] || missing="$missing $ref"
done
[ -z "$missing" ]; check "no references to skills this repo does not ship" $? "unresolved:$missing"

grep 'default_prompt:' "$YAML" 2>/dev/null | grep -qF '$html-doc'
check "openai.yaml default_prompt invokes \$html-doc" $? "missing in $YAML"

build() { # name, extra args; source $WORK/<name>.md, exit code in EC
  local name="$1"
  shift
  "$PY" "$BUILD" "$WORK/$name.md" -o "$WORK/$name.html" "$@" >"$WORK/$name.out" 2>"$WORK/$name.err"
  EC=$?
}

errors() { tr '\n' '|' <"$WORK/$1.err" | head -c 400; }

# Writes the HTML minus the inlined <style> and <script>, which mention the same class names.
markup() { # name
  "$PY" - "$WORK/$1.html" "$WORK/$1.body" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
text = re.sub(r"<style>.*?</style>", "", text, flags=re.S)
text = re.sub(r"<script>.*?</script>", "", text, flags=re.S)
open(sys.argv[2], "w", encoding="utf-8").write(text)
PY
}

count() { # name, literal
  grep -oF -- "$2" "$WORK/$1.body" | wc -l | tr -d ' '
}

doc() { # name, section body on stdin, front matter extra in $2
  {
    printf -- '---\ntitle: 시험 문서\n%b---\n\n## 설치 {icon=download}\n\n' "${2:-}"
    cat
  } >"$WORK/$1.md"
}

for example in report guide comparison slides; do
  cp "$ROOT/assets/examples/$example.md" "$WORK/$example.md"
  cp "$ROOT/assets/examples/before.svg" "$ROOT/assets/examples/after.svg" "$WORK/"
  build "$example" --strict
  check "example $example.md builds with --strict" "$EC" "exit $EC: $(errors "$example")"
  html="$WORK/$example.html"
  [ -f "$html" ] || continue
  ! grep -Eiq "(src|srcset|poster)=[\"']?https?://|url\([\"']?https?://|@import" "$html"
  check "example $example: no remote src or url()" $? "$(grep -Eio ".{40}(src|url\()[^ ]{0,40}https?://.{0,40}" "$html" | head -3)"
  ! grep -Eiq '<script[^>]*[[:space:]]src=' "$html"
  check "example $example: no <script src>" $? "found <script src"
  ! grep -Eiq '<link[[:space:]>]' "$html"
  check "example $example: no <link>" $? "found <link"
done

expect_error() { # name, message
  build "$1"
  [ "$EC" = 1 ] && grep -qF "error: $2" "$WORK/$1.err" && [ ! -f "$WORK/$1.html" ]
  check "error: $1" $? "exit $EC: $(errors "$1")"
}

expect_clean() { # label, name
  build "$2" --strict
  check "$1" "$EC" "strict exit $EC: $(errors "$2")"
}

printf -- '---\nkind: 보고\n---\n\n## 설치 {icon=download}\n\n본문.\n' >"$WORK/no-title.md"
expect_error no-title "front matter needs 'title:'"

printf -- '---\ntitle: 시험 문서\n---\n\n## 설치 {icon=no-such-icon}\n\n본문.\n' >"$WORK/bad-icon.md"
expect_error bad-icon "unknown icon 'no-such-icon'"

printf ':::nosuch\n본문.\n:::\n' | doc bad-container
expect_error bad-container "unknown container ':::nosuch'"

printf '![원격 그림](https://example.com/a.png)\n' | doc remote-image
expect_error remote-image "remote image 'https://example.com/a.png'"

printf '[누름](javascript:alert(1)) 참고.\n' | doc link-js
expect_error link-js "link 'javascript:alert(1)' uses javascript:"
grep -qF ':7: error:' "$WORK/link-js.err"
check "error: link-js names the source line" $? "$(errors link-js)"

printf '[누름](DATA:text/html,hi) 참고.\n' | doc link-data
expect_error link-data "link 'DATA:text/html,hi' uses data:"

printf '[누름](vbscript:msgbox) 참고.\n' | doc link-vbscript
expect_error link-vbscript "link 'vbscript:msgbox' uses vbscript:"

printf '<p><a href="https://example.com/a">외부 문서</a></p>\n' | doc raw-a-href
expect_clean "raw HTML link to an https page builds" raw-a-href

printf '<p><abbr title="JavaScript: 소개">JS</abbr></p>\n' | doc raw-title-js
expect_clean "a title that starts with JavaScript: builds" raw-title-js

printf '<p><a href="javascript:alert(1)">누름</a></p>\n' | doc raw-a-js
expect_error raw-a-js "link 'javascript:alert(1)' uses javascript:"

printf '<p>\n<img src="//cdn.example.com/a.png" alt="그림">\n</p>\n' | doc raw-src-protocol-relative
expect_error raw-src-protocol-relative "raw HTML loads a remote resource"
grep -qF ':8: error:' "$WORK/raw-src-protocol-relative.err"
check "error: raw-src-protocol-relative names the source line" $? "$(errors raw-src-protocol-relative)"

printf '<div style="background:url(http://example.com/a.png)">본문</div>\n' | doc raw-css-url
expect_error raw-css-url "raw HTML loads a remote resource"

printf '<style>.a { background: url("//cdn.example.com/a.png") }</style>\n' | doc raw-style-url
expect_error raw-style-url "raw HTML loads a remote resource"

printf '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" srcset="https://example.com/a.png 2x" alt="그림">\n' | doc raw-srcset
expect_error raw-srcset "raw HTML loads a remote resource"

printf '<svg viewBox="0 0 10 10"><use href="https://example.com/s.svg#a"/></svg>\n' | doc raw-svg-use
expect_error raw-svg-use "raw HTML loads a remote resource"

printf '<div onclick="alert(1)">본문</div>\n' | doc raw-onclick
expect_error raw-onclick "raw HTML runs script"

printf '<p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="점"></p>\n' | doc raw-data-img
expect_clean "raw HTML with an inline data: image builds" raw-data-img

printf '[다른 절](#nowhere) 참고.\n' | doc missing-anchor
expect_error missing-anchor "link to '#nowhere' has no target"

printf ':::notes\n본문.\n' | doc unclosed
expect_error unclosed "unclosed ':::notes'"

expect_warning() { # name, message
  build "$1"
  local plain="$EC"
  grep -qF "warning: $2" "$WORK/$1.err"
  local warned=$?
  local detail
  detail="$(errors "$1")"
  rm -f "$WORK/$1.html"
  build "$1" --strict
  [ "$plain" = 0 ] && [ "$warned" = 0 ] && [ "$EC" = 1 ]
  check "warning: $1 (--strict exits 1)" $? "exit $plain, strict exit $EC: $detail"
}

printf '설치는 빠름 — 5분이면 끝남.\n' | doc em-dash
expect_warning em-dash "sentence joined with an em dash"

printf '26.11.24 배포.\n' | doc short-year
expect_warning short-year "two-digit year"

printf '본문.\n\n## 한계 {icon=info}\n\n없음.\n' | doc habit-heading
expect_warning habit-heading "section '한계' is a habit heading"

printf '본문.\n\n## 한눈에 {icon=list}\n\n| 안 | 크기 |\n|---|---:|\n| 가 | 1 |\n' | doc glance-heading
expect_warning glance-heading "section '한눈에' is a habit heading"

printf '그림은 JPEG 로 저장.\n' | doc josa-space
expect_warning josa-space "space between a Latin word and its Korean particle"

rows() { # n, state tag or empty
  printf '| 항목 | 상태 | 값 |\n|---|---|---:|\n'
  i=1
  while [ "$i" -le "$1" ]; do
    printf '| 항목 %d | %s | %d |\n' "$i" "$2" "$i"
    i=$((i + 1))
  done
}

expect_markup() { # label, name, literal, expected count ("+" for at least one)
  build "$2"
  if [ "$EC" != 0 ]; then check "$1" 1 "build exit $EC: $(errors "$2")"; return; fi
  markup "$2"
  local n
  n="$(count "$2" "$3")"
  if [ "$4" = "+" ]; then [ "$n" -ge 1 ]; else [ "$n" = "$4" ]; fi
  check "$1" $? "found $n of $3, expected $4"
}

rows 5 "" | doc table5
expect_markup "5-row table is sortable" table5 'sortable' 1
rows 4 "" | doc table4
expect_markup "4-row table is not sortable" table4 'sortable' 0
expect_markup "short first-column labels stay on one line" table4 'keycol' 1
printf '| 빈 곳 | 보완 |\n|---|---|\n| 회의 끝 자동 서식 회의록이 사라짐 | 작성 단추 |\n' | doc tablelong
expect_markup "long first-column labels may wrap" tablelong 'keycol' 0
{ printf '{cols=1,1,2}\n'; rows 4 ""; } | doc tablecols
expect_markup "cols sets column widths" tablecols '<col style="width:25.00%">' 2

rows 10 ':ok[반영]' | doc table10
expect_markup "10-row table with state tags gets a filter" table10 'data-filter' 1
expect_markup "state tags carry data-state" table10 'data-state="ok"' 10
rows 9 ':ok[반영]' | doc table9
expect_markup "9-row table gets no filter" table9 'data-filter' 0

printf -- '- [ ] 첫 할 일\n- [x] 끝난 할 일\n' | doc tasks
expect_markup "task list items become checkboxes" tasks 'type="checkbox"' 2

printf ':::tabs\n+++ Windows\n윈도 설명.\n+++ macOS\n맥 설명.\n:::\n' | doc tabs
expect_markup ":::tabs renders one tab per +++" tabs 'role="tab"' 2

printf ':::tabs{.toggle}\n+++ 지금\n지금 설명.\n+++ 계획\n계획 설명.\n:::\n' | doc tabs-toggle
expect_markup ":::tabs{.toggle} draws a segmented toggle" tabs-toggle 'class="tabs toggle"' 1
printf ':::tabs{.toggle}\n+++ 가\n가.\n+++ 나\n나.\n+++ 다\n다.\n+++ 라\n라.\n:::\n' | doc tabs-toggle-many
expect_error tabs-toggle-many ":::tabs{.toggle} is for two or three"
printf ':::tabs{.toggle}\n+++ 하나\n하나.\n:::\n' | doc tabs-toggle-one
expect_error tabs-toggle-one ":::tabs{.toggle} is for two or three"
printf ':::tabs{.pages}\n+++ 결과\n### 요약\n본문.\n+++ 방법\n### 기준\n본문.\n:::\n' | doc tabs-pages
expect_markup ":::tabs{.pages} draws page tabs" tabs-pages 'class="tabs pages"' 1
printf -- '---\ntitle: 발표\nlayout: slides\n---\n\n## 첫 장 {icon=flag}\n\n:::tabs{.pages}\n+++ 가\n가.\n+++ 나\n나.\n:::\n' >"$WORK/pages-deck.md"
expect_error pages-deck ":::tabs{.pages} is for a document"
printf ':::tabs{.toggle}\n+++ 지금\n:::arch\n+++ 화면 | 앱\n+++ 저장소 | 표\n- 앱 -> 표\n:::\n+++ 계획\n:::arch\n+++ 화면 | 앱\n+++ 저장소 | 새 표:new\n- 앱 -> 새 표 | new\n:::\n:::\n' | doc tabs-nested-arch
expect_markup ":::arch layers inside a tab stay in the figure" tabs-nested-arch 'role="tab"' 2

printf ':::steps[x]{check}\n1. 첫 단계\n2. 둘째 단계\n:::\n' | doc steps-check
expect_markup ":::steps{check} makes every step a task" steps-check 'class="task"' 2
expect_markup ":::steps{check} shows progress" steps-check 'class="prog"' 1

printf '본문.\n' | doc review 'review: on\n'
expect_markup "review: on adds a memo button per section" review 'class="memo-btn"' 1
expect_markup "review: on embeds the reader state" review 'id=reader-state' 1
printf '본문.\n' | doc no-review
expect_markup "no review: no memo button" no-review 'memo-btn' 0

printf -- '- 상위\n  - 하위 하나\n  - 하위 둘\n' | doc nested-list
expect_markup "nested list stays a list" nested-list '<ul>' 2
expect_markup "nested list items are not folded into a paragraph" nested-list '<li>하위 둘</li>' 1
printf ':::steps\n1. 첫 단계\n   - 하위 하나\n   - 하위 둘\n:::\n' | doc steps-nested
expect_markup ":::steps keeps a nested list" steps-nested '<li>하위 둘</li>' 1
printf -- '목록 앞 문단.\n- 가\n- 나\n' | doc para-then-list
expect_markup "list right after a paragraph starts a list" para-then-list '<li>나</li>' 1

printf ':::details[코드]\n```\n:::\n```\n:::\n' | doc fence-in-container
expect_markup "':::' inside a fence does not close the container" fence-in-container '<code>:::</code>' 1

printf '본문.\n' | doc fm-comment 'review: on   # 메모\nlang: en  # 영어\nmeta:  # 상자\n  대상: 사용자  # 주석\n'
expect_markup "front matter comment does not turn review off" fm-comment 'class="memo-btn"' 1
expect_markup "front matter comment stays out of lang" fm-comment 'lang="en"' 1
expect_markup "front matter comment stays out of meta" fm-comment '<dd>사용자</dd>' 1
printf -- '---\ntitle: "C# # 입문"\n---\n\n## 설치 {icon=download}\n\n본문.\n' >"$WORK/fm-quoted.md"
expect_markup "quoted front matter value keeps '#'" fm-quoted '<h1>C# # 입문</h1>' 1

printf -- '- 가\n- 나\n\n1. 하나\n2. 둘\n' | doc list-kinds
expect_markup "bullet list ends where a numbered list starts" list-kinds '<ul>' 1
expect_markup "numbered list after a bullet list is its own list" list-kinds '<ol>' 1
printf '1. 하나\n\n중간 문단.\n\n2. 둘\n' | doc list-start
expect_markup "numbered list resumed after a paragraph keeps its number" list-start '<ol start="2">' 1

printf '<kbd>Ctrl</kbd>+<kbd>S</kbd>로 저장하면 **중요** 표시.\n' | doc inline-tag-para
expect_markup "paragraph starting with an inline tag stays a paragraph" inline-tag-para '<p><kbd>Ctrl</kbd>' 1
expect_markup "paragraph starting with an inline tag gets inline markup" inline-tag-para '<strong>중요</strong>' 1
printf '<div class="raw">원시</div>\n' | doc raw-block
expect_markup "line starting with a block tag stays raw HTML" raw-block '<div class="raw">원시</div>' 1

printf '안내는 https://example.com/docs에서 확인.\n' | doc autolink-josa
expect_markup "autolink stops before a Korean particle" autolink-josa 'href="https://example.com/docs"' 1
printf '[https://a.example.com](https://a.example.com) 참고.\n' | doc autolink-label
expect_markup "link whose label is a URL is not nested" autolink-label '</a>' 1
printf '참고(https://example.com/b).\n' | doc autolink-paren
expect_markup "URL in parentheses is linked" autolink-paren 'href="https://example.com/b"' 1

printf '| R&D 구분 | 값 |\n|---|---|\n| 가 | 1 |\n' | doc table-amp
expect_markup "table data-label is escaped once" table-amp 'data-label="R&amp;D 구분"' 1
printf '| [문서](docs.md) | 값 |\n|---|---|\n| 가 | 1 |\n| 나 | 2 |\n| 다 | 3 |\n' | doc table-head-once
build table-head-once
n="$(grep -c "relative link 'docs.md'" "$WORK/table-head-once.err")"
[ "$n" = 1 ]; check "table header is parsed once" $? "got $n warnings"

printf '| 항목 | 값 |\n|---|---|\n| 가 | — |\n' | doc dash-cell
expect_clean "em dash alone in a table cell is not a joined sentence" dash-cell
printf '| 항목 | 값 |\n|---|---|\n| 가 | 빠름 — 5분 |\n' | doc dash-in-cell
expect_warning dash-in-cell "sentence joined with an em dash"
printf 'Ubuntu 24.04.1에서 확인.\n' | doc version-triplet
expect_clean "version number is not a two-digit year" version-triplet
printf '배포일은 26.11.24.\n' | doc short-year-end
expect_warning short-year-end "two-digit year"
printf '본문.\n\n## 반영 결과 {icon=check}\n\n본문.\n\n## 설정 변경 {icon=settings}\n\n본문.\n\n## 알려진 결함 {icon=bug}\n\n본문.\n\n## 질문 모음 {icon=help-circle}\n\n본문.\n\n## 미포함 {icon=minus-circle}\n\n본문.\n\n## 다음 {icon=arrow-right}\n\n본문.\n' | doc noun-headings
expect_clean "noun-phrase headings are not sentences" noun-headings
printf '본문.\n\n## 설정이 바뀝니다 {icon=info}\n\n본문.\n' | doc sentence-heading
expect_warning sentence-heading "heading '설정이 바뀝니다' reads as a sentence"

printf '1. 설치\n\n   ```sh\n   npm i\n   ```\n' | doc item-code
expect_markup "code block in a numbered item loses the item indent" item-code '<code>npm i</code>' 1

printf -- '---\ntitle: 발표\nlayout: slides\n---\n\n## 첫 장 {icon=flag}\n\n- 가\n\n:::speaker\n노트 문장\n:::\n\n## 둘째 장 {icon=list}\n\n본문\n\n---\n\n이어지는 장\n\n```\n---\n```\n' >"$WORK/deck.md"
expect_markup "slides: cover + one per section + one per top-level ---" deck '<section class="slide' 4
expect_markup "slides: '---' starts a continuation slide" deck 'class="slide cont"' 1
expect_markup "slides: '---' inside a code fence does not split" deck '<code>---</code>' 1
expect_markup "slides: speaker notes become an aside" deck '<aside class="speaker"><p>노트 문장</p></aside>' 1
expect_markup "slides: control bar" deck 'data-act="overview"' 1
printf ':::speaker\n노트\n:::\n' | doc speaker-in-doc
expect_warning speaker-in-doc ":::speaker notes only show in 'layout: slides'"
printf -- '---\ntitle: 발표\nlayout: slides\n---\n\n## 많음 {icon=list}\n\n- 1\n- 2\n- 3\n- 4\n- 5\n- 6\n- 7\n- 8\n' >"$WORK/deck-long.md"
expect_warning deck-long "slide '많음' has 8 list items"
printf -- '---\ntitle: 발표\nlayout: foo\n---\n\n## 장 {icon=list}\n\n본문\n' >"$WORK/deck-bad.md"
expect_error deck-bad "layout 'foo' is not doc or slides"

printf ':::steps\n1. 내려받음\n\n   ```bash\n   git clone x\n   ```\n\n   -> 폴더가 생김\n2. 다음\n:::\n' | doc then-after-code
expect_markup "'->' after a code block in a step is the result line" then-after-code '<p class="then">' 1
expect_markup "'->' after a code block is not left as text" then-after-code '-&gt;' 0
printf ':::steps\n1. 확인\n   -> `Grp` 값이 같은 카드\n:::\n' | doc then-code
expect_markup "inline code in a result line stays inside one text item" then-code '<span><code>Grp</code> 값이 같은 카드</span></p>' 1
printf '```text Claude Code\n/plugin install x\n```\n\n```text\nplain\n```\n' | doc fence-label
expect_markup "fence name after the language becomes the corner label" fence-label '<span class="lang">Claude Code</span>' 1
expect_markup "text fence shows no label" fence-label 'class="lang"' 1
printf ':::steps{check}\n1. 하나뿐\n:::\n' | doc one-step
expect_markup "a single checked step has no progress count" one-step 'class="prog"' 0
grep -qF '@page{size:960px 540px' "$WORK/deck.html"
check "slides set the 16:9 print page" $? "no slide @page in deck.html"
! grep -qF '960px 540px' "$WORK/report.html"
check "documents keep the A4 print page" $? "slide page size leaked into report.html"

printf '본문.\n\n## 디스크 {icon=server sub=2 TB}\n\n본문.\n' | doc stray-attr
expect_warning stray-attr "section '디스크': stray words 'TB'"

cp "$ROOT/assets/examples/before.svg" "$WORK/shot.svg"
printf '![폰 화면](shot.svg "캡션"){width=390}\n' | doc img-width
expect_markup "image width suffix sets the shown width" img-width 'width="390"' 1

printf '[BLUF](https://en.wikipedia.org/wiki/BLUF_(communication)), 끝\n' | doc link-parens
expect_markup "link URL keeps balanced parentheses" link-parens 'wiki/BLUF_(communication)"' 1

printf '본문.\n' | doc ask 'ask: main 반영 여부. 권장 반영\n'
expect_markup "ask: becomes the decision box under the title" ask '<b>결정 요청</b> main 반영 여부. 권장 반영' 1

printf ':::flow\n지금\n- 작성 | 2분\n계획\n- 작성 | 삭제 | ask\n:::\n' | doc flow-rows
expect_markup "flow rows share the column count" flow-rows 'style="--n:1"' 2
expect_markup "flow change mark and legend" flow-rows '<li class="m-ask">' 1

printf ':::grid\n| 위치 | 1 녹음 | 2 끝 |\n|---|---|---|\n| DB | :keep[`a_b`|전사] :del[draft|초안] | :new[digest|정리본] |\n:::\n' | doc grid
expect_markup "grid keeps '|' inside a mark in one cell" grid '<td data-label="1 녹음">' 1
expect_markup "grid marks become chips" grid 'class="mk m-del"' 1
expect_markup "grid legend lists the marks used" grid '<span class="lg m-new">' 1

printf ':::stack{unit=칸}\n지금\n- 유지 | 49 | keep\n- 초안 | 6 | del\n계획\n- 유지 | 49 | keep\n:::\n' | doc stackbar
expect_markup "stack scales rows to the largest total" stackbar 'style="width:89.1%"' 1

printf ':::lanes\n+++ 가 | 언제든\n- 가-1 | 삭제 | ask\n+++ 나\n- 나-1 | 보강\n:::\n' | doc lanes
expect_markup "lanes make one column per phase" lanes '<div class="lane">' 2

printf '참석 :meter[5/7]\n' | doc meter
expect_markup "meter shows the share" meter 'style="width:71%"' 1

printf ':::flow\n- 작성 | 2분 | gone\n:::\n' | doc bad-mark
expect_error bad-mark "flow mark 'gone' is not one of"

printf '본문.\n' | doc ask-list 'ask:\n  - 첫 결정\n  - 둘째 결정\n'
expect_markup "ask: list becomes numbered decisions" ask-list '<b>결정 요청 2건</b><ol><li>첫 결정</li><li>둘째 결정</li></ol>' 1

printf ':::merge[지금 → 계획]\n- 조각 | `a.wav` | 폴더 | keep\n- 경로 | 칸 | 폴더 | chg\n- 초안 | `draft` | 삭제 | ask\n= 폴더 | 파일 하나\n:::\n' | doc merge
expect_markup "merge spans a destination over its sources" merge 'style="grid-row:1 / 3"' 1
expect_markup "merge draws one line per source" merge '<path class=' 3
expect_markup "merge destination reached only by ask is a bin" merge '<li class="bin"' 1

printf ':::merge\n- 조각 | a\n:::\n' | doc merge-bad
expect_error merge-bad ":::merge lines are"

printf ':::cards\n- 79 → 49 | 회의 표 칸\n:::\n' | doc card-arrow
expect_markup "card number with an arrow strikes the old value" card-arrow '<s>79</s>49' 1

printf ':::merge\n:::\n' | doc merge-empty
expect_error merge-empty ":::merge needs"

printf ':::flow\n지금\n- 녹음 | 30초\n계획\n:::\n' | doc flow-empty-row
expect_error flow-empty-row ":::flow row '계획' has no"

printf ':::cards\n- 나옴 | 문장 시각\n- 9 | 반영\n:::\n' | doc card-word
expect_warning card-word "card '나옴' has no digit"
printf ':::cards\n- 79 → | 회의 표 칸\n:::\n' | doc card-arrow-half
expect_error card-arrow-half "card number '79 →' needs a value"

printf ':::merge\n- 녹음 조각 | a | 회의 폴더\n= 회의 폴더 | 녹음 파일 하나\n:::\n' | doc merge-clamp
expect_markup "a one-row destination note is clamped to one line" merge-clamp 'style="--clamp:1"' 1

printf -- '---\ntitle: 발표\nlayout: slides\ntheme: dark\n---\n\n## 장 {icon=list}\n\n본문\n' >"$WORK/deck-theme.md"
expect_warning deck-theme "theme: only applies to documents"

printf ':::flow\n- 녹음 | 30초\n- 전사 | 조각\n:::\n\n:::flow\n- 정리 | 회의 뒤\n- 보고 | 서식\n:::\n' | doc fig-repeat
expect_warning fig-repeat ":::flow right after another :::flow in this section"
printf ':::flow\n- 녹음 | 30초\n- 전사 | 조각\n:::\n\n## 정리 {icon=list}\n\n:::flow\n- 정리 | 회의 뒤\n- 보고 | 서식\n:::\n' | doc fig-repeat-other
build fig-repeat-other --strict
check "the same diagram in the next section is not a repeat" "$EC" "exit $EC: $(errors fig-repeat-other)"
printf ':::tabs{group=os}\n+++ Windows\n:::flow\n- 설치 | exe\n- 실행 | 시작 메뉴\n:::\n+++ macOS\n:::flow\n- 설치 | dmg\n- 실행 | 응용 프로그램\n:::\n:::\n' | doc fig-repeat-tabs
build fig-repeat-tabs --strict
check "the same diagram in two tab panels is not a repeat" "$EC" "exit $EC: $(errors fig-repeat-tabs)"
printf ':::cycle\n- Plan | weekly\n- Do | daily\n- Check | Friday\n:::\n\n:::quadrant[Bets]{x="Cost" y="Value"}\n- Search | 0.2 0.8\n:::\n' | doc fig-en 'lang: en\n'
build fig-en --strict
markup fig-en
check "figure fallback words follow an English document" "$([ "$EC" = 0 ] && [ "$(count fig-en 'back to 1 Plan')" -ge 1 ] && [ "$(count fig-en '>High<')" -ge 1 ] && [ "$(count fig-en '>None<')" -ge 1 ] && [ "$(count fig-en '돌아감')$(count fig-en '>높음<')$(count fig-en '<p>없음<')" = 000 ]; echo $?)" "exit $EC: $(errors fig-en)"
printf ':::flow\n- Draft | weekly | new\n- Review | Friday | del\n:::\n' | doc fig-en-marks 'lang: en\n'
build fig-en-marks --strict
markup fig-en-marks
check "mark names follow an English document" "$([ "$EC" = 0 ] && [ "$(count fig-en-marks 'class="pill">New<')" = 1 ] && [ "$(count fig-en-marks '신규')" = 0 ]; echo $?)" "exit $EC: $(errors fig-en-marks)"
printf ':::seq[x]\n= A | B\n- A -> B | first\n- A -> B\n:::\n' | doc fig-line
build fig-line
check "a figure error points at its own line" "$(grep -q 'fig-line.md:10: error' "$WORK/fig-line.err"; echo $?)" "$(errors fig-line)"
printf ':::quadrant[x]{x="a" y="b"}\n- **fast** :kbd[F2] | 0.2 0.8\n:::\n' | doc fig-tip
build fig-tip --strict
markup fig-tip
check "a quadrant tooltip is the plain name" "$([ "$EC" = 0 ] && [ "$(count fig-tip 'title="fast F2"')" = 1 ]; echo $?)" "exit $EC: $(errors fig-tip)"
printf ':::states\n- [*] -> A\n- [*] -> A\n- [*] -> B\n- A -> B | go\n:::\n' | doc states-starts
build states-starts
check "two starts are named once each" "$(grep -q "'\[\*\] -> A', '\[\*\] -> B'" "$WORK/states-starts.err"; echo $?)" "$(errors states-starts)"
printf '| 기능 | 상태 |\n|---|---|\n| 녹음 | :icon[plus|ok|등록] |\n' | doc icon-state
build icon-state --strict
markup icon-state
check "a state icon gets its colour and tooltip" "$([ "$EC" = 0 ] && [ "$(count icon-state 'class="ic-st ok" role="img" aria-label="등록" title="등록"')" = 1 ]; echo $?)" "exit $EC: $(errors icon-state)"
printf ':icon[plus|green]\n' | doc icon-state-bad
build icon-state-bad
check "an unknown icon state is an error" "$([ "$EC" != 0 ] && grep -q 'state must be one of' "$WORK/icon-state-bad.err"; echo $?)" "exit $EC"
printf ':::states[넓은 상태]\n- [*] -> 실패\n- 실패 -> 요약 생성 | 30일 경과\n- 요약 생성 -> 업로드 지연 | 시작\n- 업로드 지연 -> 일시정지 | 만료\n- 일시정지 -> 화자 분리 | 엔진 오류\n- 화자 분리 -> 확정 | 취소\n- 확정 -> 대기 | 재개\n- 대기 -> 녹음 중 | 재개\n- 녹음 중 -> 보관 | 다시 전사\n- 요약 생성 -> 검토 대기 | 녹음 종료\n- 검토 대기 -> 녹음 중 | 재시도\n- 일시정지 <-> 전사 중 | 재시도 · 만료\n- 확정 -> 확정 | 녹음 종료\n- 보관 -> [*]\n- 검토 대기 -> [*]\n:::\n' | doc states-wide
build states-wide
check "a state diagram too wide in one direction is drawn the other way, never silently a list" "$([ "$EC" = 0 ] && ! grep -q 'too wide to draw' "$WORK/states-wide.err" && grep -q 'warning' "$WORK/states-wide.err"; echo $?)" "$(errors states-wide)"

printf '요청(2026-12-08) 처리, 길이(3 m 이상), 폭 0.38 m에서 2026. 12. 10. 개정, 도면 A31-002-01-A-007 기준.\n' | doc nobreak
expect_markup "a date keeps its parentheses on one line" nobreak '<span class="nw">(2026-12-08)</span>' 1
expect_markup "a number keeps its unit on one line" nobreak '<span class="nw">3 m</span>' 1
expect_markup "a number keeps its unit before a particle" nobreak '<span class="nw">0.38 m</span>' 1
expect_markup "a dotted date stays on one line" nobreak '<span class="nw">2026. 12. 10.</span>' 1
expect_markup "a hyphenated drawing number stays on one line" nobreak '<span class="nw">A31-002-01-A-007</span>' 1
printf '[2026-12-08 보고](https://example.com/2026-12-08)와 `3 m` 그리고 50 %% 와 1층 7개.\n' | doc nobreak-skip
expect_markup "links, code, percent and Korean counters are left alone" nobreak-skip 'class="nw"' 0

printf '본문.\n' | doc theme-bad 'theme: neon\n'
expect_error theme-bad "theme 'neon' is not one of"

printf '본문.\n' | doc print-sections 'print: sections\n'
expect_markup "print: sections sets the body class" print-sections 'print-sections"' 1

printf '본문.\n' | doc print-bad 'print: pages\n'
expect_error print-bad "print 'pages' is not groups or sections"

printf '본문.\n' | doc theme-dark 'theme: dark\n'
expect_markup "theme sets the body class" theme-dark '<body class="theme-dark">' 1

for fig_test in "$HERE"/figs/*.sh; do
  [ -f "$fig_test" ] && . "$fig_test"
done

node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$node_major" -ge 22 ] 2>/dev/null; then
  for suite in render-test interact-test; do
    node "$HERE/$suite.mjs" >"$WORK/$suite.log" 2>&1
    ec=$?
    sed 's/^/  /' "$WORK/$suite.log"
    check "$suite.mjs" "$ec" "exit $ec"
  done
else
  printf 'SKIP  render-test.mjs, interact-test.mjs: Node 22+ not found\n'
fi

printf '\n=== %d passed, %d failed ===\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
