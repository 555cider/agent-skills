# :::cycle

Which steps repeat, and what does the last step feed back into the first? A loop: an
improvement cycle, a recurring meeting, a review round.

```
:::cycle[교정이 전사를 고치는 순환]
회의 1건마다 한 바퀴
- 전사 | 음성 → 문장
- 화자 분리 | 문장마다 화자
- 담당자 교정 | 이름·용어 수정
- 용어 사전 갱신 | 다음 전사에 반영 | new
:::
```

Steps in order, `단계 | 설명 | mark`, the last two optional; 3 to 8 steps, not nested
(two steps that alternate read better as `:::flow`). One plain line, anywhere, is the
centre note: what one turn of the loop is or when it runs.

Steps sit on an ellipse clockwise from the top, numbered, with an arrowhead midway on
each arc; the last arc returns to step 1. Where the column is too narrow for the loop
(and always on phones), the steps read as a numbered list with a return line from the
last step to the first and "1 전사로 돌아감" under it. A loop too wide to draw at any
width is a build warning and shows as the list.

A mark styles the step's box and adds a small label; `new`, `del`, `ask` and `hold`,
which say whether the step exists, also colour the arcs into and out of it. Two kinds
or more get a legend.
