# Choosing a diagram

Pick the diagram by the relationship the reader has to see, not by habit. Ask what
question the figure answers, find it in the first column, and use that directive. A
document with several figures uses different types for different relationships; the
build warns when one type follows itself.

| The reader asks | Relationship | Directive | Syntax |
|---|---|---|---|
| In what order does it happen? | steps in one line, now vs planned | `:::flow` | [syntax.md](syntax.md#containers) |
| Which steps do the variants share, and where do they part? | 2 or 3 kinds through one pipeline | `:::metro` | [figs/metro.md](figs/metro.md) |
| Who sends what to whom, in what order? | messages between actors over time | `:::seq` | [figs/seq.md](figs/seq.md) |
| What state can it be in, and what moves it? | states and transitions, retries, side states | `:::states` | [figs/states.md](figs/states.md) |
| What is it made of, level by level? | hierarchy, parts of parts | `:::tree` | [figs/tree.md](figs/tree.md) |
| When does each thing happen? | dated periods and points, today | `:::timeline` | [figs/timeline.md](figs/timeline.md) |
| Which phase holds which work? | undated phases with their items | `:::lanes` | [syntax.md](syntax.md#containers) |
| Where does each option stand on two criteria? | position on two axes | `:::quadrant` | [figs/quadrant.md](figs/quadrant.md) |
| What repeats and feeds back? | a loop that returns to its start | `:::cycle` | [figs/cycle.md](figs/cycle.md) |
| Which parts call which, by layer? | components and calls, before and after | `:::arch` | [figs/arch.md](figs/arch.md) |
| Where does each scattered thing end up? | many sources into fewer destinations | `:::merge` | [syntax.md](syntax.md#containers) |
| How big is each share of the whole? | composition by amount | `:::stack` | [syntax.md](syntax.md#containers) |
| Where is each kind of data kept? | items across storage places | `:::grid` | [syntax.md](syntax.md#containers) |
| What does each part of this screen do? | numbered parts of a screenshot | `:::callout` | [figs/callout.md](figs/callout.md) |
| How do the counts compare? | quantity per category | `:::bars` | [syntax.md](syntax.md#containers) |
| What are the key numbers, before and after? | a few headline values | `:::cards` | [syntax.md](syntax.md#containers) |
| What changed on this screen? | the same screen twice | `:::compare` | [syntax.md](syntax.md#containers) |

Change marks (`keep chg new del ask hold`) work in every diagram that has boxes or
steps, so one figure can show the current and the planned state together instead of
two figures or a 현황/계획 table.

Two figures that answer the same question are one figure too many: keep the clearer one.
A section with no relationship to show needs no figure: a table, a screenshot or a few
bullets carry it. The document's first figure is the one thing the reader must see first
(SKILL.md section 2), not a summary of the sections below.
When none of these fits, draw inline SVG in a raw HTML block rather than forcing the
material into the nearest directive.
