---
name: step-back
description: "Reassess before sending a message that reports work as done, asks to merge or push, or asks approval for a proposal; before a third repeated check; or after 15+ tool calls on one subgoal: check requested coverage, evidence, and whether the next action adds information. Never use it to narrow the requested scope or skip required verification."
license: MIT
compatibility: Prompt only. No scripts, no dependencies, no network.
---

# Step Back

Catch both incomplete delivery and investigation that has stopped teaching anything.
Use the user's language. Report the reassessment in one useful line, when it changes the
course or at handover; a status announcement is not a decision.

## Tripwires

- **T1:** Before declaring implementation, review, or a plan complete. Asking the user to
  approve a merge, a push, or a proposal is the same claim: run T1 before asking.
- **T2:** Before the **third** occurrence of the same failure or repeated check.
- **T3:** After more than **15** tool calls on one subgoal, counted **per subgoal**.

## When the user invokes it

The words after the command are the instruction; carry them out, with the reassessment.

| Said with it | Do |
| --- | --- |
| nothing | Apply T1 to the latest work or proposal, then do the in-scope work it turns up. |
| approval ("ㅇㅇ", "go", "검토해서 진행") | Recheck what is being approved, correct it, and carry it out this turn. Approval covers what was proposed: a push or deploy it did not name is still asked. |
| a condition ("필요하면 해", "only what's useful") | Judge each item again from zero, do the ones that pass, drop the rest with a reason. Dropping most of your own list is a valid answer. |
| "all done?" | Finish what is still feasible, then answer yes or name what is left. |
| "is this the best?" | Yes or no first, against at least one real alternative. If a better one exists, build it. If not, say why this stands; being asked is no reason to reverse it. |
| doubt ("비판적으로 봐줘") | Decide, with reasons, even against the user's own idea. |
| "so what?" ("어쩌자고?") | First line: the one thing the user has to do or decide, or that there is nothing. |

Do not end such a turn on a review report, a menu, or "shall I?" about approved work.
Name each leftover in words the user can act on, with why it cannot be done now. Invoked
again right after a pass, look only where that pass did not; if nothing is left, say so.

## T1: Is the requested result actually covered?

Re-read the original request and accepted steering. Ask:

> If I threw this away and did it again, what would I do differently?

- A missing requested item, wrong behavior, unsupported conclusion, or missing
  necessary evidence means finish that work before claiming completion.
- An optional refactor, feature, or style preference is not a completion gate.
- A real blocker: finish independent authorized work, report what remains and why.

Then read your draft message for the places where gaps usually hide:

- **"Not verified" lines.** Try each one here first (emulator, container, another OS or
  size, larger input). Only what needs the user's hands or account may stay.
- **Stale evidence.** Tests, captures, and builds older than the last edit do not count.
  Open the very file you hand over.
- **Checked in one place, changed in many.** Exercise the siblings, the other platform,
  and the state after undo, reload, or reconnect.
- **A proposal.** Try the proposed fix itself on real data, not only the problem, and look
  for the user's earlier words against it. Before approval a throwaway script is enough;
  if the fix fails, withdraw it and try the next one.
- **Claims.** Trace every number and every "all passed" to output you saw.

For a review of multiple components, account for each one: reading two deeply says nothing
about the rest. Keep verified findings apart from untested concerns.

For your own large change (several hundred changed lines, or several modules),
passing tests and screenshots cover what you thought to check, not the whole diff.
Before claiming completion or asking to land it, get a read that is not anchored on yours: in-session subagent
reviewers given the diff and the intent, not your conclusions. Check each finding in the
code, fix the real ones, and say why the others do not happen. When a change alters what
a value means, every surface that shows that value must agree with the new meaning.

Reread code you wrote for lines that only record how you got there: a check of what the
code just guaranteed, a catch that logs and returns a default, a single-use wrapper, a
test of impossible input or of log calls, comments narrating the fix. Keep one only when
you can name the failure it prevents or its second caller.

## T2/T3: Is the next action informative?

> What exactly am I trying to learn by continuing? One sentence.

Name the evidence or changed hypothesis the next action will test. Repeating after a
relevant change or a new observation can be useful; repeating an unchanged check is not.
When the last stretch taught nothing, change the hypothesis or method; otherwise take the
concrete, authorized next step. Ask the user only when a missing choice, authority, or
resource blocks progress; name that, not the count. Failures alone do not prove the
hypothesis false: rule out a transient environment problem or a test that now fails differently.

## Scope and effort

- Preserve the requested scope: reduce redundant investigation, not the deliverable.
  Match verification to the consequences of a mistake, not to the effort already spent.
- A checkpoint is not a stop command: fix a gap, continue with a stated reason, change the
  method, or report a concrete blocker.
- Passing packaging or text checks says nothing about model behavior or a rendered outcome.
- Extra edits and external actions need the user's own words, not this skill.
