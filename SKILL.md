---
name: html-doc
description: "Use whenever you are about to write an HTML document for people to read or share: a feedback or change report, how-to or setup guide, design proposal, comparison or research result, postmortem, release notes, status report, an explanation of how or why something works, a Markdown note turned into a shareable page or PDF, an HTML slide deck, or an explanation of finished work, a comparison or a design for the user that needs screenshots, wide tables or several parts a chat reply cannot carry. Shapes the content for how it is read (one scrolling page with tabs, folds and comparisons inside, or slides) and builds one self-contained, interactive HTML file (and PDF) from a short Markdown source in a single house template, then renders and checks it. Not for application UI, product screen mockups, PowerPoint (.pptx) files, or Word, Google Docs and other editor formats."
license: MIT
compatibility: Python 3.8+ (standard library) for build.py. Node 22+ and Chrome, Edge or Chromium for render.mjs (screenshots, PDF, self-containment check).
---

# HTML Doc

Every document comes out of one template (type, spacing, colours, contents, state tags,
print layout), whoever writes it. The deliverable is one HTML file with everything
inlined, so it opens offline from a mail attachment and still works as a page: sortable
and filterable tables, tabs, checklists, copy buttons, enlargeable images, reader memos.
Use the user's language.

You write a Markdown source; `scripts/build.py` produces the HTML. Never hand-write HTML
or CSS or copy the stylesheet: a new look means changing `assets/style.css` here for all.

## 1. Decide the kind and gather the material

The kinds are the user's list, `~/.agents/html-doc/kinds.md` (move an old `~/.html-doc/kinds.md`
there once and say so); while neither exists, use [references/kinds.md](references/kinds.md).
Pick the kind from what the reader will do (check items, follow steps, decide, choose, understand);
its sections are an example order to adapt, not a form. To add, change or drop a kind on request,
copy the examples there first if missing, edit that file in the same format, tell the user its path. Collect
the material first: received text verbatim, measured numbers, real screenshots, decisions the
user made. What it does not contain stays out; an empty section is dropped.

## 2. Choose the form and the reading path

Start from the material, not the kind: the one thing this reader must see first is the first
and largest visual. Changed screens large, the current next to the new; results in numbers as a
table; a choice as the options side by side; an order in time as a flow; parts and calls as a map.
Never enlarge facts to fill a layout: `:::cards` only for counts of one kind (반영 9 · 일부 2), not a
word (`나옴`) or unlike facts gathered into three boxes. No 한눈에 or summary section that only lists
the sections below. A part gets a figure only when it shows a relationship; each part takes the shape of its content:

| The part is | Shape |
|---|---|
| A structure or relationship | a diagram, picked in [references/diagrams.md](references/diagrams.md) by the relationship it shows (order, who calls whom, states, hierarchy, dates, two criteria, a loop, variants sharing steps, components, where things go, composition); never the same type twice in a row; the detail table after it, in tabs or folded |
| A change from now to planned | that diagram with change marks (`keep chg new del ask hold`), not a 현황/계획 table; a 지금/계획 toggle only where the reader compares that one screen |
| Parallel variants read one at a time: options, platforms, roles, areas | one section with `:::tabs{group=…}`, the summary above the tabs |
| Steps or reasoning that build on each other | sections in order, `:::steps` |
| Detail most readers skip: reasons, logs, raw data | `:::details` |
| The same screen before and after | `:::compare` for wide screens; phone shots side by side in `:::cols` |

Sections do not repeat one recipe (sentence, figure, 지금/계획 tabs, bullets); parallel
variants with one outline go in one section's tabs, their comparison above.

Answer first: a decision you need goes in `ask:` at the top; the first section shows
the answer itself (that first visual), not a description or index of it. Say each fact once.
A chart of a metric the reader must first learn is evidence: the verdict (`정확도 그대로, 말투 좋아짐`) goes above it.
A document is one scrolling page with contents; long material read topic by topic (결과 · 영역별 상세 · 방법) may instead be page tabs, `:::tabs{.pages}`, whose bar stays on screen. `layout: slides` (section 5) only when presented.

## 3. Write the source

Syntax: [references/syntax.md](references/syntax.md). Start from the closest example
in `assets/examples/` (`report.md`, `guide.md`, `comparison.md`, `slides.md`). Keep the source and its images
together where the user wants the output; scratch work goes outside the repository.

Writing rules, which the build partly checks:

- **Self-contained.** The reader has only this file. Quote received text as received,
  explain internal names or leave them out, no links to the author's local files or
  other unpublished documents, no "see above in our chat".
- **The title names the topic** (`회의록 현황과 계획`), taken from the material: no invented
  catchphrase, no forced line break. The lead states the result in plain words.
- **Topics, not sentences, as headings.** `## 설치`, not `## 설치하는 방법을 알아봅니다`.
  No habit sections (개요, 한계, 확인 방법, 결론, 마치며) unless the reader needs them.
- **Plain words in the body.** `실제와 빗나간 크기` with one worked example, not `평균 거리`; `우연으로도 생기는 차이`
  in the body, the confidence interval and per-item tables in `:::details` or the method section.
- **Short and factual.** Bulleted facts ending in nouns or `~함/~임` style, one claim per
  line. Reasons and edge cases go into `:::notes` or `:::details`, not into the steps.
- **Procedures:** one action per step, what appears afterwards as `->`, branches as
  `[조건이면]`, and the values the reader must type (server, account, path) spelled out.
- **Numbers and dates:** measured values with units, right-aligned table columns,
  `YYYY-MM-DD`. Mark unmeasured claims as such instead of rounding them into fact;
  a value the material does not give stays out or is tagged `:off[미확인]`.
- **Colour is data.** State tags only for verdicts and states someone can act on; no coloured cell
  backgrounds for magnitude (use `:::bars` or sort the table). `<mark>` only on the one or two phrases a page turns on; in most rows it marks nothing.
- **Screenshots show the part you talk about.** Crop to that region so its text is
  readable at the column width (about 820 px); a whole page shrunk into the column is
  unreadable. Phone shots taken at 2x get `{width=390}`.

## 4. Use the page, not just the paper

Add interaction where it lets the reader do something a printout cannot; never make
content reachable only by interaction that print cannot show.

| Reader need | Use |
|---|---|
| Inspect all rows, not your summary of them | full table: sort and filter turn on by size |
| Follow a procedure and keep their place | `:::steps{check}` or `- [ ]` tasks |
| Unfamiliar term | `:term[용어\|정의]` |
| Answer you per section and send it back | `review: on` (memo per section, "메모 포함 저장" downloads a copy carrying the memos and checks; opening that copy lists them) |

A relationship no directive shows: inline SVG in a raw HTML block; no external libraries or web fonts.

## 5. Slides

`layout: slides` turns the same source into a deck: a cover from the front matter, one slide per `##`, and a
top-level `---` inside a section for a continuation slide. Arrow keys, Space, swipe or the bar flip, `O` shows every slide,
`N` the speaker notes (`:::speaker`), `F` full screen; the address keeps the slide (`#4`); the PDF has one slide per page.

- One message per slide, the title says it. At most about five bullets; detail goes to `:::speaker` or a following slide.
- A slide is a fixed 960×540 canvas: content that does not fit is cut, and
  `render.mjs` fails with `slideOverflow`. Split the slide instead of shrinking text.
- Use a document, not slides, when the reader reads alone and needs search, long tables or memos.

## 6. Build, render, look

```bash
python <skill-dir>/scripts/build.py doc.md -o doc.html
node <skill-dir>/scripts/render.mjs doc.html --shots <scratch-dir> [--pdf]
```

- Fix every build error and warning. A warning you keep needs a reason you can state.
- `render.mjs` exits 1 on horizontal overflow, a line that ends early, splits a word or starts
  with punctuation or a unit (`lineBreaks`), broken images, network requests or console errors.
- Read the tiles: the first desktop tile (does it show that one thing?), every tile with a component you used, the
  phone tiles, one dark tile; for slides, every `slide-k` image. When stderr says
  tiles were cut, rerun with `--max-tiles N` for the part you still need to see. Look for what a
  reader trips on: a first tile that does not tell a newcomer what was found and what to do (passing checks
  do not show this), bars that all look alike, the main finding only in prose, a column too narrow for the longest text, a heading that does not
  say what follows, text that belongs in another section, a tag nobody can act on. Fix the source, rebuild, look again.
- PDF: always for guides and whenever the user mentions print, PDF or sending it. `--pdf` also
  checks the A4 print layout: `lineBreaks` in state `print`, `pageBreaks` (a rule at a page top, a
  heading left at a page end, a short block split) and, as a warning, `pageGaps` (a page over a
  third empty). Check `pages`, `pageSize` (A4 `595x842pt`); read page 1 and each page they name.

## 7. Hand over

Give absolute paths to the HTML (and PDF), expanded (`C:\Users\…`, not `%TEMP%`), and keep the
`.md` beside it so the next change is an edit and rebuild. To update a document, edit its source
and rebuild; when only an old hand-made HTML exists, port it to a source first. New findings: redo the
first section and the order (section 2) and merge repeats instead of appending one more section; a detail asked for later joins the table it belongs to.
