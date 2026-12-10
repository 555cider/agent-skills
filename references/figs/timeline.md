# :::timeline dated timeline

What starts and ends when, and where today falls: one row per task with its name and
dates on the left, a bar on a proportional date axis on the right, single dates as
diamonds, and a line for today across every row. On phones the name and dates sit
above a full-width bar.

```
:::timeline[도입 일정]{today=2026-12-10}
+++ 전사
- 전사 엔진 교체 | 2026-11-03 ~ 2026-12-19 | chg
- 회의 용어 사전 | 2026-12-01 ~ 2027-01-16 | new
- 1차 시연 | 2026-11-14
+++ 운영
- 시범 운영 | 2027-02-16 ~ 2027-03-13 | ask
:::
```

| Line | Meaning |
|---|---|
| `- 이름 \| YYYY-MM-DD ~ YYYY-MM-DD \| mark` | bar from the start day through the end day |
| `- 이름 \| YYYY-MM-DD \| mark` | point event (diamond) |
| `+++ 이름` | group heading row for the lines below it |
| `{today=YYYY-MM-DD}` | today line and badge; the axis stretches to include it. Without it there is no line |

The axis runs from the first of the earliest month to the end of the latest month, with
month ticks; ten weeks or less get Monday ticks instead. Tick labels thin out on narrow
widths (print, phone), and the year shows on the first tick and where it changes. A
range across two years shows both years; other dates leave the year to the axis.

Change marks colour the bar or diamond and add the mark's name after the task: `chg`
moved, `new` added, `del` dropped (struck through), `ask` date undecided, `hold` paused
(the last three dashed). Two or more marks add a legend.

Errors: a line without a date, a date that is not a real `YYYY-MM-DD` day (also in
`today=`), an end before its start, a `+++` group with no lines or no name.
