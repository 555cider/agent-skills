# :::states, sourced by tests/run.sh (doc, build, expect_markup, expect_error, expect_warning).

printf ':::states[업로드]\n- [*] -> 대기열\n- 대기열 -> 전송 중 | 연결됨\n- 전송 중 -> 확인 대기 | 전송 끝\n- 확인 대기 -> 완료 | 일치\n- 확인 대기 -> 대기열 | 불일치\n- 완료 -> [*]\n:::\n' | doc states-small
expect_markup "states: one figure" states-small '<figure class="fig fig-states">' 1
expect_markup "states: one box per state in each of the two views" states-small 'class="sb ' 8
expect_markup "states: '[*]' is a marker, not a box" states-small '<b>[*]</b>' 0
expect_markup "states: start dot per view" states-small '<circle class="st-start"' 2
expect_markup "states: end state is drawn as final" states-small 'class="sb main end"' 2
expect_markup "states: one arrowhead per transition plus the start, per view" states-small '<polygon' 10
expect_markup "states: one event label per named transition, per view" states-small 'class="st-ev"' 8
expect_markup "states: a short main path runs left to right" states-small 'class="st-view main"><div class="st-stage"' 1
expect_markup "states: a narrower top-to-bottom view for mid widths and print" states-small 'class="st-view alt"><div class="st-stage tb"' 1
expect_markup "states: the figure says how wide it must be to show" states-small 'class="st st-w' 1
expect_markup "states: transition list for narrow screens" states-small '<ol class="st-list">' 1
expect_markup "states: list marks the start and end" states-small '<em>끝 상태</em>' 1
expect_markup "states: list marks the start" states-small '<em>시작</em>' 1
expect_markup "states: key for start and end, per view" states-small 'class="st-key"' 2

printf ':::states\n= 녹음 중 | 30초 조각 | new\n- 대기 -> 녹음 중 | 녹음 시작 | chg\n- 녹음 중 <-> 일시정지 | 일시정지 · 재개\n- 녹음 중 -> 녹음 중 | 조각 업로드\n:::\n' | doc states-marks
expect_markup "states: state mark colours the box" states-marks 'class="sb main m-new"' 1
expect_markup "states: transition mark colours line, head and list row" states-marks 'class="m-chg"' 3
expect_markup "states: transition mark colours the event" states-marks 'class="st-ev m-chg"' 1
expect_markup "states: '<->' makes two transitions with their own events (diagram and list)" states-marks '>재개</span>' 2
expect_markup "states: self-loop keeps its event (diagram and list)" states-marks '>조각 업로드</span>' 2
expect_markup "states: description under the name" states-marks '<span>30초 조각</span>' 1
expect_markup "states: legend lists the marks used" states-marks '<span class="lg m-new">' 1
expect_markup "states: no end state, no key" states-marks 'class="st-key"' 0

printf ':::states\n- 가 -> 나 | 1\n- 나 -> 다 | 2\n- 다 -> 라 | 3\n- 라 -> 마 | 4\n- 마 -> 바 | 5\n- 바 -> 사 | 6\n- 사 -> 아 | 7\n- 아 -> 자 | 8\n- 자 -> 차 | 9\n- 차 -> 카 | 10\n- 카 -> 타 | 11\n:::\n' | doc states-long
expect_markup "states: a main path too long for one row runs top to bottom" states-long 'class="st-view main"><div class="st-stage tb"' 1
expect_markup "states: twelve states are allowed" states-long 'class="sb ' 12

printf ':::states\n= [*] | 시작\n- 가 -> 나\n:::\n' | doc states-bad-state
expect_error states-bad-state ":::states state lines are '= 상태 | 설명 | mark?'"
printf ':::states\n= 가 | 하나\n= 가 | 둘\n- 가 -> 나\n:::\n' | doc states-twice
expect_error states-twice ":::states state '가' is declared twice"
printf ':::states\n- 가 그리고 나\n:::\n' | doc states-bad-line
expect_error states-bad-line ":::states lines are '- 상태 -> 상태 | 사건 | mark?'"
printf ':::states\n- 가 -> 나 | 사건 | new | 덤\n:::\n' | doc states-cells
expect_error states-cells ":::states lines are '- 상태 -> 상태 | 사건 | mark?'"
printf ':::states\n- [*] -> [*]\n- 가 -> 나\n:::\n' | doc states-init
expect_error states-init ":::states '[*] -> [*]': '[*]' only starts ('[*] -> 상태') or ends ('상태 -> [*]')"
printf ':::states\n- 가 <-> 나 | 오감\n:::\n' | doc states-two-way
expect_error states-two-way ":::states '가 <-> 나' takes two events: '가는 사건 · 오는 사건'"
printf ':::states\n- 가 -> 나 | 하나\n- 가 -> 나 | 둘\n:::\n' | doc states-dup
expect_error states-dup ":::states transition '가 -> 나' is given twice"
printf ':::states\n= 가 | 설명\n:::\n' | doc states-empty
expect_error states-empty ":::states needs '- 상태 -> 상태 | 사건' lines"
printf ':::states\n- 가 -> 나\n- 나 -> 다\n- 다 -> 라\n- 라 -> 마\n- 마 -> 바\n- 바 -> 사\n- 사 -> 아\n- 아 -> 자\n- 자 -> 차\n- 차 -> 카\n- 카 -> 타\n- 타 -> 파\n:::\n' | doc states-13
expect_error states-13 ":::states has 13 states; at most 12 fit one diagram"
printf ':::states\n- [*] -> 가\n- [*] -> 나\n- 가 -> 나\n:::\n' | doc states-starts
expect_error states-starts ":::states has 2 starts"
printf ':::states\n= 보관\n- 가 -> 나\n:::\n' | doc states-lonely
expect_error states-lonely ":::states state '보관' has no transition"
printf ':::states\n- 가 -> 나\n- 다 -> 라\n:::\n' | doc states-apart
expect_error states-apart ":::states state '다' is not linked to '가'"
printf ':::states\n- 가 -> 나 | 사건 | gone\n:::\n' | doc states-mark
expect_error states-mark "states mark 'gone' is not one of"

printf ':::states\n- [*] -> 가\n- 가 -> 나 | 아주 길고 긴 사건 이름이 여기에 붙음\n- 나 -> 가 | 아주 길고 긴 되돌림 사건 이름이 여기에 붙음\n- 가 -> 다 | 아주 길고 긴 오류 사건 이름이 여기에 붙음\n- 다 -> 가 | 아주 길고 긴 재시도 사건 이름이 여기에 붙음\n- 나 -> 다 | 아주 길고 긴 만료 사건 이름이 여기에 붙음\n- 다 -> 나 | 아주 길고 긴 재개 사건 이름이 여기에 붙음\n:::\n' | doc states-crowded
expect_warning states-crowded ":::states event '아주 길고 긴 만료 사건 이름이 여기에 붙음' (나 -> 다) has no free spot"
printf ':::states\n- [*] -> 실패\n- 공유됨 -> 녹음 중 | 다시 전사\n- 녹음 중 -> 대기 | 다시 전사\n- 대기 -> 전사 중 | 다시 전사\n- 삭제 -> 예약 | 만료\n- 녹음 중 -> 실패 | 시작\n- 공유됨 -> 삭제 | 네트워크 끊김\n:::\n' | doc states-cross
expect_warning states-cross ":::states transition '삭제 -> 예약' crosses state '공유됨'"

cp "$HERE/figs/states.md" "$WORK/states-sample.md"
build states-sample --strict
check "states: sample builds with --strict" "$EC" "exit $EC: $(errors states-sample)"
gaps="$("$PY" - "$WORK/states-sample.html" <<'PY'
import re, sys
sys.stdout.reconfigure(encoding="utf-8")
html = open(sys.argv[1], encoding="utf-8").read()
num = lambda s: [float(v) for v in re.findall(r"-?\d+(?:\.\d+)?", s)]

def sample(d):
    pts, cur = [], None
    for op, args in re.findall(r"([MLQC])([^MLQC]*)", d):
        v = num(args)
        ps = [tuple(v[i:i + 2]) for i in range(0, len(v), 2)]
        if op == "M":
            cur = ps[-1]
            continue
        ctrl = [cur] + ps
        for i in range(1, 41):
            t, q = i / 40, ctrl
            while len(q) > 1:
                q = [tuple(a[k] + (b[k] - a[k]) * t for k in (0, 1)) for a, b in zip(q, q[1:])]
            pts.append(q[0])
        cur = ps[-1]
    return pts

inside = lambda p, r: r[0] <= p[0] <= r[2] and r[1] <= p[1] <= r[3]
bad, seen, close = [], 0, 0
for v in re.findall(r'<div class="st-view.*?</svg>.*?(?=<div class="st-view|<ol class="st-list")', html, re.S):
    x0, y0 = num(re.search(r'viewBox="([^"]+)"', v).group(1))[:2]
    mask = re.search(r"<mask .*?</mask>", v, re.S)
    rects = re.findall(r'<rect x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"', mask.group(0)) if mask else []
    holes = [(float(x), float(y), float(x) + float(w), float(y) + float(h)) for x, y, w, h in rects[1:]]
    masked = re.search(r'<g mask="url\(#[^)]+\)">(.*?)</g>', v, re.S)
    paths = re.findall(r'<path[^>]* d="([^"]+)"', masked.group(1) if masked else v)
    pts = [p for d in paths for p in sample(d)]
    tips = [(i, q) for i, d in enumerate(paths) for q in (num(d)[:2], num(d)[-2:])]
    close += sum(1 for i, a in tips for j, b in tips if i < j and (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 < 100)
    for lx, ly, text in re.findall(r'class="st-ev[^"]*" style="--x:([-\d.]+);--y:([-\d.]+)[^"]*">([^<]*)', v):
        cx, cy = float(lx) + x0, float(ly) + y0
        core = (cx - 10, cy - 7, cx + 10, cy + 7)
        hit = [p for p in pts if inside(p, core)]
        seen += bool(hit)
        if any(not any(inside(p, h) and inside(core[:2], h) and inside(core[2:], h) for h in holes) for p in hit):
            bad.append(text)
print(f"{close} {seen} {len(set(bad))} {','.join(sorted(set(bad)))}")
PY
)"
read -r close on_line no_gap names <<EOS
$gaps
EOS
[ "${on_line:-0}" -gt 0 ] && [ "${no_gap:-1}" = 0 ]
check "states: a line under its own event label has a gap behind the label" $? "labels on a line: ${on_line:-?}, without gap: ${names:-?}"
[ "${close:-1}" = 0 ]
check "states: lines meet a box at points at least 10px apart" $? "$close pairs of line ends closer than 10px"
