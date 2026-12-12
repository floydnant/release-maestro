Closes [MAE-000](https://linear.app/floyd-haremsa/issue/MAE-000) or N/A

<!--
The issue line, "TL;DR", and "What changed" are required.
Automated PRs with a fixed, generated description may omit "TL;DR".
Add, rename, or drop other sections to fit the change.

Use "Closes" only when this PR implements the whole Linear issue. For partial or related work,
use "Related to [MAE-123](<issue URL>)" and state this PR's scope in "What changed".
Use "Closes N/A" when no issue applies. Replace the placeholder and remove instructional comments.

Do not list passing checks. CI reports those. Name failed checks, verification gaps, and material
local evidence that CI does not cover in Notes. Do not describe pending checks as passed.
-->

## TL;DR

<!--
Summarize the problem and resulting behavior in one or two sentences.
-->

## What changed

<!--
Write for a reader who did not follow the work. Explain what changes for users or maintainers,
and why. Then describe the parts a reviewer needs to understand before opening the diff.
Keep this section brief when the summary already explains a small change.

Write in plain English. Use active voice and the same term for the same thing.
Keep related facts together so the reader can follow the reason.
Cut filler and unexplained jargon. Shorten sentences that need a second read.

Add Mermaid diagrams in this section when it helps a reviewer understand the change.
Use a flowchart for changed routing or ownership, a sequence diagram for interactions between
processes, or a state diagram for lifecycle changes. Show before and after when the difference
would otherwise be hard to follow.

Use names from the code and domain docs, label the changed paths, and keep only the participants needed to explain them.
Check the diagram against the final implementation and update it after relevant edits.
Skip diagrams for simple changes where prose already explains the behavior.
-->

## Blast radius

<!--
Keep this section for a credible risk of consequential breakage beyond the edited files.
Use .agents/skills/blast-radius/SKILL.md for that risk. Name the affected behavior, the decisive
safety assumption, and the evidence. Mark unchecked claims unproven.
For guidance changes, name affected agent workflows when their behavior changes.
Delete this section for low-risk changes where it adds no useful information.
-->

## Recovery

<!--
Keep this section when packaging, releases, migrations, or persistent data change how someone
recovers from a failure. State the actual rollback, reinstall, or restore steps and their limits.
A code revert does not necessarily reverse a database migration. Do not invent a restore step
for a change that needs none. Delete this section when it does not apply.
-->

## Evidence

<!--
For visible or interactive changes, link screenshots or a recording when they help prove the behavior.
Follow .agents/skills/file-pr/SKILL.md for capture and attachment handling.
Replace evidence when later changes make it stale. Keep captures out of Git.
Delete this section when evidence adds no useful proof.
-->

## Notes

<!--
Optional. Keep trade-offs, failed checks or verification gaps, risks, and follow-ups a reviewer
cannot read from the diff. Link an ADR when it owns the decision. Delete this section when empty.
-->
