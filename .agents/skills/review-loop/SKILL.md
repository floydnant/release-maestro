---
name: review-loop
description: Review code and address findings in bounded rounds. Use when the user asks for a review loop or to review and fix findings.
---

# Review loop

Pin the requested outcome and base before round one. Only the user can expand the scope.
In each round, run [code-review](../code-review/SKILL.md). Before editing, classify each valid
finding against that original scope, including findings about earlier fixes.

- **Introduced regression** — The diff breaks behavior that worked at the base. Record the
  failing sequence and restore the behavior.
- **Required correctness fix** — Without this change, the requested outcome or a repository
  requirement governing the diff would fail. Name the requirement and show how it fails.
- **Independent follow-up** — The requested change can ship correctly without this work.
  Leave it out of the diff. For work worth pursuing, link existing Linear tickets or group
  related findings into proposals with evidence and a way to verify the fix. Publish only
  when authorized.

Use [address-review](../address-review/SKILL.md) to fix the first two categories. Prefer narrowing
or reverting an earlier fix when that restores correctness and still meets the request. Report
independent follow-ups separately. They never trigger another round.

- Default to three rounds total. Round one covers the full requested diff. Later rounds inspect
  fixes, affected consumers, and open findings within scope.
- Extend to five rounds only for security, permissions, authentication, data loss, shared state or
  concurrency, an evidenced blocker that remains open, or an explicit user request.
- Keep a finding ledger in the conversation or ignored `tmp/` notes. Record each finding's round,
  source axis, classification, evidence, disposition, and verification. Keep IDs stable across rounds.
- Within the limit, run another round after any substantive fix, including guidance that changes
  agent behavior. Stop when a round makes no such fixes. Declined nits and changes limited to
  wording or formatting need no further round.
- At the limit, report unresolved findings and verification gaps. Do not claim a clean review
  unless a review of the latest relevant changes supports it.
