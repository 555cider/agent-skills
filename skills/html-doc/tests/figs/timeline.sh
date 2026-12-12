# :::timeline checks, sourced by tests/run.sh.

doc tl-basic <<'EOF'
:::timeline[도입 일정]{today=2026-12-10}
+++ 전사
- 전사 엔진 교체 | 2026-11-03 ~ 2026-12-19 | chg
- 실시간 자막 | 2026-11-24 ~ 2027-01-09
- 1차 시연 | 2026-11-14
+++ 운영
- 시범 운영 | 2027-02-16 ~ 2027-03-13 | ask
:::
EOF
expect_markup "timeline: figure is a numbered fig" tl-basic '<figure class="fig fig-timeline"><figcaption><span>도입 일정</span></figcaption><div class="fig-art">' 1
expect_markup "timeline: today sets the line position" tl-basic '<div class="tl tl-has-now" style="--now:26.159%">' 1
expect_markup "timeline: today badge sits left of the line in the first 60%" tl-basic '<span class="tl-now" style="left:26.159%">오늘 12월 10일</span>' 1
expect_markup "timeline: axis runs from the first month to the month after the last date" tl-basic '<span class="tl-t" style="left:0.000%"><i>2026</i>11월</span>' 1
expect_markup "timeline: January tick carries the new year" tl-basic '<span class="tl-t" style="left:40.397%"><i>2027</i>1월</span>' 1
expect_markup "timeline: a range is a bar, end date inclusive" tl-basic '<i class="tl-bar" style="left:1.325%;width:31.126%"></i>' 1
expect_markup "timeline: a single date is a point in mid-day" tl-basic '<i class="tl-pt" style="left:8.940%"></i>' 1
expect_markup "timeline: group lines become group rows" tl-basic 'class="tl-row tl-group"' 2
expect_markup "timeline: mark goes on the row with its name" tl-basic '<div class="tl-row tl-span m-chg"><div class="tl-lab"><b>전사 엔진 교체<em class="pill">변경</em></b><span>11월 3일 – 12월 19일</span>' 1
expect_markup "timeline: a range across years shows both years" tl-basic '<span>2026년 11월 24일 – 2027년 1월 9일</span>' 1
expect_markup "timeline: gridlines are drawn in every row" tl-basic '<svg class="tl-grid"' 7
expect_markup "timeline: two marks get a legend" tl-basic '<div class="legend">' 1

doc tl-weeks <<'EOF'
:::timeline{today=2026-12-23}
- 참여 부서 선정 | 2026-12-01 ~ 2026-12-04
- 1주 차 운영 | 2026-12-14 ~ 2026-12-18
- 결과 보고 | 2026-12-30
:::
EOF
expect_markup "timeline: ten weeks or less get week ticks" tl-weeks '<span class="tl-t" style="left:0.000%"><i>2026</i>11월 30일</span>' 1
expect_markup "timeline: today badge sits right of the line past 60%" tl-weeks 'class="tl-now tl-now-end"' 1
expect_markup "timeline: without a label there is no caption" tl-weeks '<figure class="fig fig-timeline"><div class="fig-art">' 1

doc tl-long <<'EOF'
:::timeline
- 1단계 | 2026-01-05 ~ 2026-09-30
- 2단계 | 2026-10-01 ~ 2027-06-30
- 공개 | 2027-07-01
:::
EOF
expect_markup "timeline: no today, no line" tl-long 'tl-has-now' 0
expect_markup "timeline: crowded month ticks are thinned for print and phone" tl-long 'class="tl-t tl-hp tl-hm"' 7
expect_markup "timeline: each width keeps its own stride" tl-long '<span class="tl-t tl-hd" style="left:15.598%">4월</span>' 1
expect_markup "timeline: a tick label too near the right edge for print and phone shows on desktop only" tl-long '<span class="tl-t tl-hp tl-hm" style="left:94.627%">7월</span>' 1

doc tl-early <<'EOF'
:::timeline{today=2026-09-15}
- 녹음 앱 개편 | 2026-11-02 ~ 2026-12-18
:::
EOF
expect_markup "timeline: the axis stretches to show today" tl-early '<i>2026</i>9월</span>' 1

doc tl-en 'lang: en\n' <<'EOF'
:::timeline{today=2026-12-10}
- Recording | 2026-11-03 ~ 2026-12-19
:::
EOF
expect_markup "timeline: English dates and badge" tl-en '>Today Dec 10</span>' 1

printf ':::timeline\n:::\n' | doc tl-empty
expect_error tl-empty ":::timeline needs '- 이름 | YYYY-MM-DD ~ YYYY-MM-DD | mark?'"

printf ':::timeline\n- 녹음 앱 개편\n:::\n' | doc tl-no-date
expect_error tl-no-date ":::timeline lines are '- 이름 | YYYY-MM-DD ~ YYYY-MM-DD | mark?'"

printf ':::timeline\n녹음 앱 개편 | 2026-11-03\n:::\n' | doc tl-bad-line
expect_error tl-bad-line ":::timeline lines are"

printf ':::timeline\n- 녹음 앱 개편 | 2026-11-31\n:::\n' | doc tl-bad-date
expect_error tl-bad-date ":::timeline date '2026-11-31' is not a YYYY-MM-DD date"

printf ':::timeline\n- 녹음 앱 개편 | 26.11.03 ~ 2026-12-01\n:::\n' | doc tl-short-date
expect_error tl-short-date ":::timeline date '26.11.03' is not a YYYY-MM-DD date"

printf ':::timeline\n- 녹음 앱 개편 | 2026-12-01 ~ 2026-11-03\n:::\n' | doc tl-backwards
expect_error tl-backwards ":::timeline '녹음 앱 개편' ends (2026-11-03) before it starts (2026-12-01)"

printf ':::timeline{today=2026-13-01}\n- 녹음 앱 개편 | 2026-11-03\n:::\n' | doc tl-bad-today
expect_error tl-bad-today ":::timeline date '2026-13-01' is not a YYYY-MM-DD date"

printf ':::timeline\n+++ 녹음\n+++ 전사\n- 전사 엔진 교체 | 2026-11-03\n:::\n' | doc tl-empty-group
expect_error tl-empty-group ":::timeline group '녹음' has no lines"

printf ':::timeline\n+++\n- 전사 엔진 교체 | 2026-11-03\n:::\n' | doc tl-nameless-group
expect_error tl-nameless-group ":::timeline '+++' needs a group name"

printf ':::timeline\n- 전사 엔진 교체 | 2026-11-03 | late\n:::\n' | doc tl-bad-mark
expect_error tl-bad-mark "timeline mark 'late' is not one of"
