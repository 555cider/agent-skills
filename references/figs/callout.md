# :::callout

```
:::callout[보고서 화면 부위]
![주간 회의 보고서 화면](report.png){width=640}
- 3.4% 20.4% | 머리말 | 회의명·일시·참석 인원 자동 채움
- 3.4% 42.3% | 화자 표시 | 이름을 누르면 한 번에 수정
- 68.5% 94.5% -> 77% 94.5% | PDF 내보내기 | 양식 그대로 A4 한 부
:::
```
Screenshot with numbered markers and a numbered description list: what each part of
a screen is and how to use it.

- The first line is the screenshot, written like any image: a local file next to the
  Markdown, embedded in the HTML. `{width=N}` sets the shown width (give it for 2x
  captures); without it the file's own pixel width is used.
- `- X% Y% | 제목 | 설명` puts a numbered marker at that point of the image (0% 0% is
  the top-left corner) and the same number on the list entry. Numbers follow line
  order. The description is optional.
- `X% Y% -> X% Y%` puts the marker at the first point and draws a short line to a dot
  at the second, so the marker can sit in a margin instead of over the text it
  explains (`→` also works).

The list sits beside the screenshot on wide screens and below it on phones and in
print. Hovering an entry rings its marker. In slides the screenshot is at most 330px
tall.

Errors: no image line first, image missing or remote, a position that is not
`X% Y%`, a value outside 0–100%, a marker without a title (it would have no list
entry), any other line, no marker lines.
Warnings: image without alt text, two markers that would overlap on the narrowest
desktop column (330px; checked when the image size can be read from PNG, JPEG, GIF,
WebP or SVG).
