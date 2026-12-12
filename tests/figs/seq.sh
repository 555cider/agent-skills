# :::seq checks, sourced by tests/run.sh.

doc seq-basic <<'EOF'
:::seq[처리 순서]
= 회의실 앱 | API 서버 | 전사 엔진
- 회의실 앱 -> API 서버 | 녹음 조각 업로드
+++ 반복 · 30초마다
- API 서버 -> 전사 엔진 | 조각 전사 요청 | new
- 전사 엔진 --> API 서버 | 문장과 시각
+++
- API 서버 -> API 서버 | 조각 합치기
- 전사 엔진 -> 전사 엔진 | 모델 올리기
- API 서버 --> 회의실 앱 | 초안 알림 | del
:::
EOF
expect_markup "seq: figure is a numbered fig" seq-basic '<figure class="fig fig-seq"><figcaption><span>처리 순서</span></figcaption><div class="fig-art">' 1
expect_markup "seq: one head box per participant" seq-basic 'class="sq-a"' 3
expect_markup "seq: one lifeline per participant" seq-basic 'class="sq-l"' 3
expect_markup "seq: six messages are not repeated at the foot" seq-basic 'sq-bot' 0
expect_markup "seq: --> draws a reply" seq-basic 'class="sq-m sq-reply' 2
expect_markup "seq: right-to-left message is reversed" seq-basic 'sq-reply sq-rev' 2
expect_markup "seq: message spans its two columns" seq-basic 'grid-column:1/3;--s:2' 2
expect_markup "seq: self message loops right" seq-basic 'class="sq-m sq-self" style="grid-row:6;grid-column:2/4"' 1
expect_markup "seq: self message in the last column loops left" seq-basic 'class="sq-m sq-self sq-lft" style="grid-row:7;grid-column:2/4"' 1
expect_markup "seq: frame head takes its own row" seq-basic '<div class="sq-fh" style="grid-row:3"><span>반복 · 30초마다</span></div>' 1
expect_markup "seq: frame box spans its head and messages" seq-basic '<div class="sq-f" style="grid-row:3/6">' 1
expect_markup "seq: messages inside a frame are marked" seq-basic 'sq-in' 2
expect_markup "seq: messages are numbered" seq-basic '<span class="sq-no">6</span>' 1
expect_markup "seq: mark colours the message and adds its name" seq-basic '<em class="pill">신규</em>' 1
expect_markup "seq: phone line names both ends" seq-basic '<span class="sq-who"><b>회의실 앱</b><i class="sq-mini"></i><b>API 서버</b></span>' 1
expect_markup "seq: two marks get a legend" seq-basic '<div class="legend">' 1

doc seq-auto <<'EOF'
:::seq
- 담당자 -> 회의실 앱 | 다시 전사
- 회의실 앱 -> API 서버 | 재요청
- API 서버 --> 담당자 | 완료
- 담당자 -> 회의실 앱 | 확인
- 회의실 앱 -> API 서버 | 보고서 요청
- API 서버 --> 회의실 앱 | 보고서
- 회의실 앱 --> 담당자 | 보고서 표시
:::
EOF
expect_markup "seq: without '=' columns follow first appearance" seq-auto '<div class="sq-a" style="grid-column:1">담당자</div><div class="sq-a" style="grid-column:2">회의실 앱</div><div class="sq-a" style="grid-column:3">API 서버</div>' 1
expect_markup "seq: more than six messages repeat the participants at the foot" seq-auto 'class="sq-a sq-bot"' 3
expect_markup "seq: without a label there is no caption" seq-auto '<figure class="fig fig-seq"><div class="fig-art">' 1

printf ':::seq\n:::\n' | doc seq-empty
expect_error seq-empty ":::seq needs '- 보내는 쪽 -> 받는 쪽 | 내용 | mark?'"

printf ':::seq\n- 앱 => 서버 | 업로드\n:::\n' | doc seq-bad-line
expect_error seq-bad-line ":::seq lines are '- 보내는 쪽 -> 받는 쪽 | 내용 | mark?'"

printf ':::seq\n- 앱 -> 서버\n:::\n' | doc seq-no-label
expect_error seq-no-label ":::seq message '앱 -> 서버' needs a label"

printf ':::seq\n= 앱 | 서버\n= 앱 | 서버\n- 앱 -> 서버 | 업로드\n:::\n' | doc seq-two-heads
expect_error seq-two-heads ":::seq has more than one '=' participant line"

printf ':::seq\n= 앱 | 서버 | 앱\n- 앱 -> 서버 | 업로드\n:::\n' | doc seq-dup
expect_error seq-dup ":::seq participant '앱' is listed twice on the '=' line"

printf ':::seq\n= 앱 | 서버\n- 앱 -> 저장소 | 업로드\n:::\n' | doc seq-unknown
expect_error seq-unknown ":::seq participant '저장소' is not on the '=' line"

printf ':::seq\n= 앱 | 서버 | 저장소\n- 앱 -> 서버 | 업로드\n:::\n' | doc seq-unused
expect_warning seq-unused ":::seq participant '저장소' sends and receives nothing"

printf ':::seq\n- 앱 -> 서버 | 업로드\n+++\n:::\n' | doc seq-stray-close
expect_error seq-stray-close ":::seq '+++' closes no open frame"

printf ':::seq\n+++ 반복\n+++\n- 앱 -> 서버 | 업로드\n:::\n' | doc seq-empty-frame
expect_error seq-empty-frame ":::seq frame '반복' has no messages"

printf ':::seq\n- 서버 -> 서버 | 정리\n:::\n' | doc seq-one
expect_error seq-one ":::seq needs at least two participants"

printf ':::seq\n- 앱 -> 서버 | 업로드 | neu\n:::\n' | doc seq-bad-mark
expect_error seq-bad-mark "seq mark 'neu' is not one of"
