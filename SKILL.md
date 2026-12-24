---
name: step-back
description: "Reassess before declaring a task or plan complete, before a third repeated check, or after 15+ tool calls on one subgoal: check requested coverage, evidence, and whether the next action adds information. Never use it to narrow the requested scope or skip required verification."
license: MIT
compatibility: Prompt only. No scripts, no dependencies, no network.
---

# Step Back

Catch both incomplete delivery and investigation that has stopped teaching anything.
Use the user's language. Report the reassessment in one useful line, when it changes the
course or at handover; a status announcement is not a decision.

## Tripwires

- **T1:** Before declaring implementation, review, or a plan complete.
- **T2:** Before the **third** occurrence of the same failure or repeated check.
- **T3:** After more than **15** tool calls on one subgoal, counted **per subgoal**.

## When the user invokes it

The words after the command are the instruction; the reassessment is how to carry it
out, never a substitute for it.

| Said with it | Do |
| --- | --- |
| nothing | Apply T1 to the latest work or proposal, then do the in-scope work it turns up. |
| approval ("ㅇㅇ", "go", "검토해서 진행") | Recheck what is being approved, correct it, and carry it out this turn. Approval covers what was proposed: a push or deploy it did not name is still asked. |
| "all done?" | Finish what is still feasible, then answer yes or name what is left. |
| "is this the best?" | Yes or no first, against at least one real alternative. If a better one exists, build it. If not, say why this stands; being asked is no reason to reverse it. |
| doubt ("비판적으로 봐줘") | Decide, with reasons, even against the user's own idea. |

Do not end such a turn on a review report, a menu, or "shall I?" about approved work.
Name each leftover in words the user can act on, with why it cannot be done now.

## T1: Is the requested result actually covered?

Re-read the original request and accepted steering. Ask:

> If I threw this away and did it again, what would I do differently?

- A missing requested item, wrong behavior, unsupported conclusion, or missing
  necessary evidence means finish that work before claiming completion.
- An optional refactor, feature, or style preference is not a completion gate.
- A real blocker: finish independent authorized work, report what remains and why.
  Coverage you did not examine is not "nothing left", and an honest limitation does not
  excuse skipping work that is still feasible and in scope.

For a review of multiple components, account for each requested component. Reading
two deeply does not justify a conclusion about the rest. Distinguish verified
findings, inspection-based concerns, and untested hypotheses.

For your own large change (several hundred changed lines, or several modules),
passing tests and screenshots cover what you thought to check, not the whole diff.
Before claiming completion, get a read that is not anchored on yours: in-session
subagent reviewers given the diff and the intent, not your conclusions, split by
area when the change is broad. Check each finding in the code, fix the real
ones, and say why the others do not happen. When a change alters what a value means
(what counts as evidence, a flag, a state), it is covered only when every surface
that shows that value agrees with the new meaning.

Reread code you wrote for lines that only record how you got there: a check of what
the code just guaranteed, a catch that logs and returns a default, a single-use
wrapper, a parameter or facade kept only for a test, a side dict beside a typed API,
a test of impossible input or of log and metric calls, comments narrating the fix.
Keep one only when you can name the failure it prevents or its second caller.

## T2/T3: Is the next action informative?

Ask:

> What exactly am I trying to learn by continuing? One sentence.

Name the evidence or changed hypothesis the next action will test. Repeating after a
relevant change or a new observation can be useful; repeating an unchanged check is not.

On repeated firing, change the hypothesis or method when the last stretch taught
nothing, and continue when there is a concrete, authorized next step. Ask the user only
when a missing choice, authority, or resource blocks progress; name that, not the count.

The number of failures alone does not prove the hypothesis false: tell an unchanged
assertion failure from a transient environment problem or a test that now fails differently.

## Scope and effort

- Preserve the requested scope: reduce redundant investigation, not the deliverable. A
  request for thoroughness justifies more work, not blind retries.
- Match verification to the consequences of a mistake, not to the effort already spent.
- A checkpoint is not a stop command. It produces a decision: fix a gap, continue with a
  stated reason, change the method, or report a concrete blocker.

## Boundaries

Judge completion from evidence you actually have, not from intent: passing packaging or
text checks says nothing about model behavior or a rendered outcome.
This skill does not authorize extra edits or external actions.
