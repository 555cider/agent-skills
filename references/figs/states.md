# :::states, state transition diagram

What states one thing goes through and which events move it between them, including
returns (retry, re-run) and side states (paused, failed).

```
:::states[회의 기록 상태]
= 화자 분리 | 발언마다 화자 지정 | new
= 삭제 | 30일 보관 뒤 영구 삭제 | chg
- [*] -> 대기
- 대기 -> 녹음 중 | 녹음 시작
- 녹음 중 <-> 일시정지 | 일시정지 · 재개
- 녹음 중 -> 녹음 중 | 30초마다 조각 업로드
- 녹음 중 -> 전사 중 | 녹음 종료
- 전사 중 -> 실패 | 엔진 오류
- 실패 -> 전사 중 | 재시도
- 전사 중 -> 화자 분리 | 전사 완료 | new
- 화자 분리 -> 삭제 | 보관 기간 만료 | chg
- 삭제 -> [*]
:::
```

| Line | Meaning |
|---|---|
| `- 상태 -> 상태 \| 사건 \| mark` | One transition. The event and the mark are optional. `A -> A` is a self-loop. |
| `- 상태 <-> 상태 \| 가는 사건 · 오는 사건 \| mark` | Both directions; the two events are split at ` · `. |
| `- [*] -> 상태` | Start state (one per diagram). Without it the first state named is the start. |
| `- 상태 -> [*]` | End state, drawn with a double outline. Several are allowed. |
| `= 상태 \| 설명 \| mark` | Optional: a description under the name and a state mark. States appear in the order they are first named. |

Marks are `keep chg new del ask hold`, as in the other diagrams: on a state they colour
its outline, on a transition its line, arrowhead and event; the legend lists the marks used.

Layout: the longest path from the start runs along the middle row, left to right. Side
states sit above or below the state they connect to, several per column; transitions
that skip or return along the row are arcs above it (returns) or below it (skips). A side state's line to a state two
or more columns away leaves through the box side facing that state, each line meets a
box at its own point, and every line breaks behind its event label. A
main path too wide for a document column runs top to bottom instead, with side states
to the left and right. The drawing scales down to 85% to fit its column; narrower than
that (phones), the figure becomes a list of states with their outgoing transitions.
When a left-to-right drawing does not fit but the top-to-bottom one does (mid widths,
print), the top-to-bottom one shows.

Errors: a line in neither form, more than three cells, a state declared twice, `[*]`
on both ends or with `<->`, `<->` without two events, the same transition twice, no
transitions, more than 12 states, two starts, a state without transitions, or a state
not linked to the start (draw a second machine in its own `:::states`).

Warnings: an event label with no free spot (shorten it) and a transition that runs
through another state (declare the states in another order). Both are rare; dense
graphs where most states hang off one or two states are the usual cause.
