# :::seq sequence diagram

Who sends what to whom, in what order: participants as columns with dashed lifelines,
one numbered arrow per message, top to bottom. On phones it becomes a numbered list,
each item naming both ends above the message.

```
:::seq[녹음에서 보고서 초안까지]
= 회의실 앱 | API 서버 | 전사 엔진 | 화자 분리
- 회의실 앱 -> API 서버 | 녹음 조각 업로드
+++ 반복 · 녹음 중 30초마다
- API 서버 -> 전사 엔진 | 조각 전사 요청 | chg
- 전사 엔진 --> API 서버 | 문장과 시각
+++
- API 서버 -> API 서버 | 조각을 녹음 파일 하나로 합침
- API 서버 -> 화자 분리 | 전체 음성 화자 분리 | new
:::
```

| Line | Meaning |
|---|---|
| `= 가 \| 나 \| 다` | participants, left to right; optional, without it columns follow first appearance |
| `- 가 -> 나 \| 내용 \| mark` | call, solid arrow; the label is required, the mark optional |
| `- 나 --> 가 \| 내용` | reply, dashed arrow |
| `- 가 -> 가 \| 내용` | a participant's own step, drawn as a loop |
| `+++ 이름` … `+++` | frame around the messages between (loop, option); a new `+++ 이름` also closes the previous one |

Change marks (`keep` `chg` `new` `del` `ask` `hold`) colour the arrow and add the mark's
name after the label; `del`, `ask` and `hold` arrows are dashed, two or more marks add a
legend. More than six messages repeat the participant boxes at the bottom.

Errors: a participant missing from the `=` line, a name listed twice, a message without
a label, an empty frame, a stray `+++`, fewer than two participants. A participant on
the `=` line that never sends or receives is a warning.
