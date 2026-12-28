# html-doc source syntax

Markdown subset plus directives. `scripts/build.py` turns it into one HTML file with
the stylesheet, script, icons and images inlined. Anything not listed here is either
plain text or a build error.

## Front matter

```
---
title: 문서 제목                      # required, becomes <h1> and <title>
kind: 반영 보고                        # optional kicker before the date
date: 2026-12-09                      # YYYY-MM-DD
lead: 한 줄 요약                       # optional, under the title
ask: main 반영 여부. 권장: 반영          # optional decision box under the lead;
                                      # several decisions: empty ask: + indented - lines
toc: auto                             # auto (5+ sections) | on | off
review: on                            # reader memo per section + "메모 포함 저장"
layout: slides                        # doc (default) | slides
theme: plain                          # plain (default) | dark | soft
print: sections                       # groups (default) | sections: each ## whole on one page
lang: ko                              # default: ko when Hangul appears, else en
meta:                                 # key-value box under the title
  대상: 베타 참여 사용자
  적용 시점: 1.4.2 빌드부터
---
```

## Sections

- `## 제목 {icon=download}` starts a section. Every `##` is a table-of-contents entry
  and gets an icon; content is indented by the icon width. `{#id}` fixes the anchor,
  `{sub=12건}` adds a grey note after the title; quote values with spaces
  (`{sub="사진 1만 장"}`).
- `###` and `####` are subheadings inside a section. `#` is an error (the title lives
  in front matter).
- Text before the first `##` is an introduction under the header.

## Inline

| Write | Result |
|---|---|
| `**굵게**`, `*기울임*`, `` `code` `` | emphasis, inline code |
| `[문구](https://…)`, `[문구](#id)` | link; `#id` must exist; `javascript:`, `vbscript:` and `data:` links are build errors |
| `:ok[반영]` `:info[변경]` `:warn[일부]` `:bad[실패]` `:off[미반영]` | state tag with icon; tables with tags get state filter chips |
| `:icon[clock]` | inline icon from `assets/icons.json` |
| `:icon[plus\|ok\|등록]` | icon in a state colour (`ok info warn bad off`) with a tooltip; for dense tables, explain the icons once in a line above |
| `:kbd[Ctrl+S]` | key cap |
| `:term[용어\|정의]` | dotted word, definition on hover, focus or tap |
| `<br>` `<kbd>` `<sub>` `<sup>` `<mark>` | allowed raw inline tags; `<br>` only in table cells and addresses, render fails one in a title or lead |

State colours mean data, not decoration: `ok` done, `info` changed or neutral news,
`warn` needs someone's action, `bad` failed, `off` not done by decision.

A date (`2026-12-08`, `2026. 12. 10.`, with parentheses right around it), a number joined by
hyphens (`2-1`, `A31-002-01`) and a number with its spaced unit (`3 m`, `200 mm`) never break
across lines; `%` and Korean counters (`7개`) are written attached.

## Blocks

- Paragraphs, `-` and `1.` lists (indent 2 or 3 spaces to nest), `- [ ]` and `- [x]`
  task items (checkbox remembered in the reader's browser), `>` quotes (use for text
  received verbatim), `---` rule.
- Fenced code with a language gets a copy button.
- `![대체 문구](shot.png "캡션")` on its own line becomes a figure. Local files are
  embedded as data URIs; remote URLs are a build error. Every image opens enlarged on
  click. `{width=390}` right after it sets the shown width, for phone screenshots
  taken at 2x (`![폰 화면](phone.png "캡션"){width=390}`).
- Pipe tables. A right-aligned column (`---:`) gets tabular numbers. Automatic
  behaviour by size:
  - 4+ columns: rows become labelled cards on phones.
  - 5+ rows: header click sorts (asc, desc, original).
  - 10+ rows: search box, plus state chips when cells hold state tags.
  - Override with an attribute line right above the table: `{.sort}` `{.nosort}`
    `{.filter}` `{.nofilter}` `{.nostack}`.
  - `{cols=11,20,33,36}` fixes the column widths as shares of the table (one whole number per
    column). Give tables of the same shape in one document the same numbers so their
    columns line up; widen a column whose words wrap badly.
- Raw HTML block (a line starting with a block tag such as `<svg>`, `<div>`,
  `<table>`, `<figure>`, `<details>`, `<img>` or `<video>`, up to the next blank line)
  for inline SVG diagrams. A line starting with an inline tag (`<kbd>`, `<mark>`…) is
  an ordinary paragraph. A remote resource (`src`, `srcset`, `poster`, SVG `href`, CSS
  `url()` or `@import` with `http(s)://` or `//`), `<script>`, `on…` handlers and `<link>`
  are build errors; `<a href="https://…">` is a link and allowed.

## Containers

Open with `:::name[label]{attrs}`, close with `:::`. Containers nest. Pick a diagram in
[diagrams.md](diagrams.md); `:::seq`, `:::states`, `:::tree`, `:::timeline`, `:::quadrant`,
`:::cycle`, `:::metro`, `:::arch` and `:::callout` are documented in [figs/](figs/).

```
:::steps[작업 이름]{icon=terminal check}
1. 단계마다 동작 하나
   -> 누른 뒤 뜨는 것 (흐린 한 줄)
2. [조건이면] 갈림길은 대괄호 꼬리표
:::
```
Numbered procedure in a box with a header. `check` adds a checkbox per step and a
progress count (from two steps). A step may hold an indented code block; a `->` line
after it is still the result line.

Code blocks: ```` ```bash ```` shows the language in the corner; a name after it
(```` ```text Claude Code ````) shows that name instead, for where to type it. `text`
alone shows nothing.

```
:::tabs{group=os}
+++ Windows
…
+++ macOS
…
:::
```
Tabs; arrow keys move between them. Tabs with the same `group` remember the reader's
choice. Print shows every panel with its label. `:::tabs{.toggle}` draws two or three
mutually exclusive views (지금 / 계획, 라이트 / 다크) as a segmented toggle instead of a
tab strip, which reads as open-ended; use it where the reader compares those views, not
as every section's opening. A box around each tab set shows how far the tabs reach (not in slides).
A nested container (a figure, table, fold) inside a tab keeps its own `+++` lines.

`:::tabs{.pages}` turns the whole document into pages: put it at the top level after the
introduction, one `+++ label` per page (결과 · 영역별 상세 · 방법), `###` headings inside. The tab
bar stays at the top of the window while the reader scrolls, switching a page from further
down jumps back to its start, and print starts each page on a new sheet under its label. Set
`toc: off` (the tab bar is the contents). Not in slides.

```
:::cards
- 9 | 반영 | 1~6, 8, 10, 12번 | ok
:::
```
Counts of one kind as one band of large figures: `number | label | detail | state`. A
card without a digit is a build warning: a word or a state goes in a sentence or a table.
`79 → 49` shows the old value small and struck through before the new one.

```
:::bars[영역별 건수]{unit=건}
- 가져오기 | 4 | ok
:::
```
Horizontal bars scaled to the largest value: `label | number | state`.

```
:::flow
- 설치 | 베타 빌드 내려받기
:::
```
Stages as stations on a line (top-to-bottom on phones). A third field is a change
mark, shown as the station style and a small label. A plain line starts a labelled row, so two rows show before and after with the
same columns:

```
:::flow[처리 흐름]
지금
- 회의 중 작성 | 요약 2분·초안 6분
계획
- 회의 중 작성 | 삭제 | ask
:::
```

Change marks, shared by every diagram (a legend lists the marks used; tree, cycle, timeline and seq,
which print the mark name on each item, add it only for two kinds or more): `keep` 유지,
`chg` 변경, `new` 신규, `del` 삭제 (struck through), `ask` 결정 대기 (dashed),
`hold` 보류 (dashed grey). Inline, `:chg[이름|설명]` is a marked chip; several in one
table cell stack.

```
:::grid
| 저장 위치 | 1 녹음 중 | 2 회의 끝 |
|---|---|---|
| DB | :keep[`tb_meeting_line`|전사 줄] :del[`draft`|초안] | :new[`tb_digest`|정리본] |
:::
```
Rows × stages map of where things are kept, chips per cell; on phones each row becomes
a card listing only its filled stages.

```
:::stack[회의 표 칸]{unit=칸}
지금
- 유지 | 49 | keep
- 초안 | 6 | del
계획
- 유지 | 49 | keep
:::
```
What a whole is made of: one proportional bar per row, scaled to the largest total;
narrow segments are named under the bar.

```
:::lanes
+++ 가. 독립 정리 | 언제든
- 가-1 회의 중 작성 삭제 | 칸 11개 | ask
+++ 나. 준비 | 다의 조건
- 나-1 자리 고르기 보강 | 표 행 늘리기
:::
```
Phases as columns of cards with arrows between them (stacked on phones).

```
:::merge[지금 → 계획]
- 녹음 조각 | `chunk-*.wav` | 회의 폴더 | keep
- 회의록 | `tb_meeting.minutes` | 정리본 표 | new
- 초안 | `draft` | 삭제 | ask
= 회의 폴더 | 녹음 파일 하나
= 정리본 표 | 판마다 한 행
:::
```
Where scattered things end up: sources on the left (`출발 | 설명 | 도착 | mark`), one
line from each to its destination on the right, destinations in the order they first
appear. `= 도착 | 설명` adds a destination's note; a destination reached only by `del`
or `ask` is drawn dashed.

A diagram with a `[label]` is numbered (`FIG 1 · 처리 흐름`) in document order.

Themes (`theme:`): `plain` is warm white with large type and hairlines; `dark` is a
dark page whose lead reads as the second, dimmer half of the title (for a presented
or screen-only document); `soft` uses rounded filled panels and one blue accent. Print
always uses the light palette.

Print keeps a group on one page: a subheading with what follows up to the next one, a
`:::cols` or `:::notes` block, a paragraph, a list of up to 10 items, a table of up to 6 rows,
a figure. A section breaks between its groups, never between its title and the first group;
a longer table breaks between rows (at least 3 on a page, header repeated). The rule between
sections ends the section above it, so no page starts with it. A printed document numbers its
pages at the foot (`3 / 12`); a deck's slides keep their own number. The PDF from `render.mjs
--pdf` has a bookmark for each heading.

`:meter[5/7]` in text or a table cell: a small bar with the value, green when full.

```
:::compare[설정 화면 전후]
![1.4.0 화면](before.png "1.4.0")
![1.4.2 화면](after.png "1.4.2")
:::
```
Before/after slider. Both images should share a size.

- `:::kv` with `- 키: 값` lines: definition list.
- `:::cols` with `+++` separator lines: side-by-side columns (stack on phones).
- `:::details[요약]`: collapsed block; "모두 펼치기" appears in the toolbar; print
  expands it.
- `:::notes[제목]`: "알아 둘 점" bullet list for exceptions and side remarks.
- `:::warn[제목]`: amber box. Only for something the reader must act on or lose data.

## Slides

With `layout: slides`: the front matter becomes the cover slide, each `##` one slide,
and a line `---` at the top level of a section (not inside a container or code fence)
starts a continuation slide with the same title. `:::speaker` holds the presenter's
notes for that slide (`N` shows them); in a document it is dropped with a warning.
`review:` and the table of contents do not apply. More than 7 list items on a slide
is a warning; content beyond the 960×540 canvas is reported by `render.mjs`.

## Icons

`assets/icons.json` holds original 24×24 stroke icons drawn for this skill (no
attribution needed). Names: alert-triangle, arrow-right, bar-chart, book-open, bug,
calendar, check, check-circle, chevrons-up-down, clock, cloud, code, compass, copy,
corner-down-right, cpu, database, download, edit, file-text, flag, folder, gauge,
git-branch, globe, help-circle, history, image, inbox, info, key, layers, lightbulb,
link, list, list-checks, lock, mail, map, message-square, minus-circle, monitor,
package, pie-chart, play, plus, printer, refresh, rocket, scale, search, server,
settings, shield, smartphone, star, table, tag, target, terminal, upload, user, users,
wrench, x, x-circle, zap. Add a new one to the JSON (inner SVG only, 24 grid,
stroke 2) rather than using a text glyph.

## Build checks

Errors stop the build: missing title, `#` heading, unknown directive, container or
icon, missing or remote image, remote resource or script in raw HTML, `javascript:`,
`vbscript:` or `data:` link, duplicate id, link to a missing `#id`, unclosed fence or
container.

Warnings: sentences joined with ` — `, invisible characters, two-digit years, author
working paths (`%TEMP%`, `.worktrees`), a space between a Latin word and its Korean
particle, habit headings (개요·한눈에·한계·확인 방법·결론·마치며…), headings that read as
sentences or end in `~하기`, images without alt text, relative links. `--strict`
turns warnings into errors.
