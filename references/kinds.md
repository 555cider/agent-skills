# Document kinds

These are examples. The user's own list lives in `~/.agents/html-doc/kinds.md` in this same
format (one `##` heading per kind, then reader, section order and front matter); once
that file exists it replaces this one, so a kind can be added, rewritten or dropped
there without touching the skill.

Pick the kind from what the reader will do with the document. Its sections are an
example order with the usual parts, not a skeleton: the first section shows the one thing
this reader must see first (SKILL.md section 2), so two documents of one kind can open
differently: a design that changes screens with the screens, one that changes a number
with the number. Reorder, merge or drop parts to fit the material; never add one it does
not support. Section titles below are default wording; rename them to the material's
own topics.

## 사용 가이드 (how-to)

Reader: someone doing the task now. Diátaxis how-to: steps toward one goal, not
explanation ([diataxis.fr](https://diataxis.fr/compass/)); GOV.UK step-by-step: numbered
steps, "and"/"or" for parallel and alternative steps.

1. 전체 흐름 `map`: `:::flow` when there are 3+ stages.
2. One section per stage, each a `:::steps{check}`; one action per step, what appears
   after it as `->`, branches as `[조건이면]`. OS or role variants in `:::tabs`. A
   screen the reader must find their way around: `:::callout` on its screenshot.
3. 문제 해결 `wrench`: table `증상 | 원인 | 해결`.

`meta`: audience, what to have ready (accounts, server addresses, input values), time
needed. Reasons go in `:::notes` after the steps, not inside them. Ship the PDF too.

## 설계 제안 (design doc, RFC)

Reader: a reviewer deciding yes, no, or change. Google design doc: context, goals and
non-goals, design, alternatives, cross-cutting concerns
([industrialempathy.com](https://www.industrialempathy.com/posts/design-docs-at-google/));
Rust RFC separates the user-facing and implementation views.

- Header: `ask:` the decisions asked for, one line each with your opinion (several:
  an indented `-` list). `meta:` the code version and what was and was not measured.

1. The proposal itself, named after it (`새 설정 화면`, `중복 묶음 기준`), in the form the
   change takes: new screens large next to the current ones; changed numbers as a
   table (before, after); a changed flow as `:::flow` with a 지금 and a 계획 row;
   a choice between designs as the options side by side. Not a table listing the
   sections below.
2. One section per part the change touches, each in the shape of its content: a
   relationship as its diagram ([diagrams.md](diagrams.md): `:::arch`, `:::states`,
   `:::seq`, `:::grid`, `:::stack`, `:::tree`), a screen as the screenshot, values as
   a table, a short rule as bullets. The problem in one verdict sentence above when it
   is not obvious; 지금/계획 tabs only where the reader compares that view.
3. 단계 `git-branch`: `:::timeline` when the phases have dates, else `:::lanes`, one
   column per phase; ordering reasons as bullets.
4. Evidence (a trial, a measurement) as a table with `:meter[]` cells.
5. 검토한 대안 `scale` or 설계 검토 `shield`: table, gaps and the chosen fix.
6. 상세 `layers`: `:::tabs` per area with the full tables, only the rows that change;
   long migration rules in `:::details`.
7. 참고 `history`: history and known defects, folded.

Use `review: on`. `meta` may add status (초안·검토 중·확정·폐기) and reviewers.

## 비교·조사 결과

Reader: someone choosing. Lead with the recommendation.

1. 추천 `check-circle`: recommendation and the one or two facts it rests on. (This is
   the reader's answer, not a habit "결론" at the end.) When the question is whether to switch
   or change something: a table `달라지는 것 | 결과 | 근거`, one row per thing the reader cares
   about, 결과 as a state tag (좋아짐·그대로·나빠짐), 근거 as one plain fact.
2. 비교표 `table`: candidates as rows, criteria as columns; measured values right-aligned
   with units; each claim tagged 측정·가정·미정 where it matters.
3. One section per deciding criterion: one sentence with the finding, then one figure that shows
   it. For an experiment pick the cases where the difference is visible, with the reference value
   marked (`| info`), and say they were picked; all cases go in `:::details` (charts as `:::bars`); the
   candidates on the two criteria that matter most as a `:::quadrant`.
4. 조사 방법 `search`: sample, sources, date, baseline.

## 장애 회고 (postmortem)

Reader: the team and stakeholders. Google SRE example postmortem order
([sre.google](https://sre.google/sre-book/example-postmortem/)).

1. 요약 `file-text`: what happened, impact, duration, status (`meta` for date and owner).
2. 영향 `users`: who, how many, for how long, numbers.
3. 원인 `bug`: root cause and trigger.
4. 대응 `zap`: detection and resolution.
5. 후속 조치 `list-checks`: table `조치 | 종류 | 담당 | 상태`.
6. 타임라인 `clock`: table `시각 | 사건`, last.

## 릴리스 노트

Reader: users of the product. Keep a Changelog: newest first, ISO dates, grouped by
Added, Changed, Deprecated, Removed, Fixed, Security
([keepachangelog.com](https://keepachangelog.com/en/1.1.0/)).

One section per version (`## 1.4.2 {icon=package sub=2026-12-08}`; several components
released together: `## agent-memory 1.6.2`), inside it `###`
groups 추가·변경·수정·제거·보안, each a list in user terms. Breaking changes first in
a `:::warn`.

## 진행 현황 (status report)

Reader: a manager reading for 30 seconds. Progress, plans, problems.

1. 현황 `gauge`: one overall state tag (never better than the worst area) and
   the key numbers in a table (`:::cards` only for counts of one kind).
2. 완료 `check-circle`: 3 to 5 items.
3. 다음 할 일 `calendar`: table `할 일 | 담당 | 기한`.
4. 막힌 곳·요청 `alert-triangle`: what is needed from whom.

## 설명 (explanation)

Reader: someone who asked to understand something (how a system works, why it behaves
a certain way, what a concept means) and will read once, start to finish. Diátaxis
explanation: understanding-oriented, not steps and not a reference table
([diataxis.fr](https://diataxis.fr/explanation/)).

- `lead:` the answer in one plain sentence. No `ask:` unless a decision follows.

1. 전체 그림 `map`: one diagram of the whole before any part, picked by what is being
   explained ([diagrams.md](diagrams.md)): parts and calls (`:::arch`), messages over
   time (`:::seq`), states (`:::states`), levels (`:::tree`), a loop (`:::cycle`).
2. One section per part, in the order the reader meets them; each opens with the one
   sentence it explains, then a small example (a real value, a code line, a screenshot).
3. 헷갈리기 쉬운 점 `help-circle`: the wrong mental model next to the right one, as a
   table or `:::compare`.
4. 더 볼 곳 `book-open`: source files, docs or measurements, linked.

## 작업 결과 (finished work for the requester)

Reader: the person who asked for the work, deciding whether to accept it. Use it
instead of a long chat reply when the result needs screenshots, tables or several
parts. Answer first (BLUF, Minto's pyramid), then show rather than describe
(assertion-evidence): the reader judges the thing itself, not your list of its
features. Each fact appears once; the ask box, the lead and the sections do not repeat
one another.

- Header: `ask:` the decision you need and your recommendation in one line; `lead:`
  what came out, in one line. No `meta:` box unless it holds something the reader acts
  on. Nothing to decide: no `ask:`.

1. 결과물 `image`: first, because it is what the reader judges. One `:::tabs` panel
   per variant; each panel opens with one sentence saying what to look at and why it
   is built that way, then a readable crop of exactly that.
2. 요청별 확인 `list-checks`: one row per thing the reader asked for, in their words;
   the second column says where to see it (a tab above, a measured fact), not a
   feature list. State tags only when rows differ; all the same goes once in the
   heading (`sub="7건 모두 반영"`). Additions beyond the request as their own rows.
3. 근거 `book-open`, when choices rest on research: one row per choice with the
   linked source.
4. 검증 `search`: one line of numbers (tests, files, devices); the list of problems
   found and fixed goes in `:::details`.

A list of received requests or feedback (several items to answer one by one): in 요청별
확인 quote each item verbatim (`번호 | 받은 원문 | 처리 | 반영 내용`, state tags in 처리),
put `:::cards` by outcome above it, one `:::details` per item not done or done in part
with the reason, and use `review: on` so the reader can answer item by item.

## 발표 (slides)

Reader: an audience listening, then the same people reading the PDF later. Use
`layout: slides`. Lead with the answer (assertion-evidence: the slide title states the
point, the body shows the evidence).

1. Cover: title, one-line `lead` with the main number, `meta` for presenter and period.
2. 요점 `check-circle`: the two or three things to remember.
3. One slide per point: a table, `:::cards`, `:::bars`, `:::compare` or a short list
   as evidence. Longer explanations in `:::speaker`.
4. 다음 할 일 `calendar` or 결정 요청 `flag`: what you need from the audience.

## Anything else

Order sections by what the reader looks for first, name them as topics (noun
phrases), and keep one role per section. When the document mixes kinds (a guide that
also explains a design), split it into two documents or put the explanation in
`:::details`.
