---
name: address-review
description: Evaluate supplied review feedback and fix in-scope findings. Use when asked to address a review, PR comments, or findings from a review loop.
---

# Address review

Reuse the requested outcome and base pinned by the review loop. For standalone feedback,
establish them from the user's request, the original task, and the PR when available.
Only the user can expand the scope.

Validate each finding against the current code and repository constraints. Record whether it
is valid and worth addressing. Before editing, classify each valid finding against the original
scope, including findings about earlier fixes.

- **Introduced regression** — The change breaks behavior that worked at the base. Record the
  failing sequence.
- **Required correctness fix** — Without this fix, the requested outcome or a repository
  requirement governing the change would fail. Name the requirement and show how it fails.
- **Independent follow-up** — The requested change can ship correctly without this work.
  Leave it out of the diff. For work worth pursuing, link existing Linear tickets or group
  related findings into proposals with evidence and a way to verify the fix. Publish only
  when authorized.

Fix only introduced regressions and required correctness issues. Stop and report any ADR
conflict. Use [codebase-design](../codebase-design/SKILL.md#during-implementation) to make
the smallest coherent change in the owning code and affected callers. Prefer narrowing or
reverting an earlier fix when that restores correctness and still meets the request.

Follow [verification-loop](../verification-loop/SKILL.md) for the affected behavior. Mark a
finding resolved only after verifying the fix. Report each disposition and any verification gaps.
Explain rejections and deferrals with evidence. List independent follow-ups separately.
