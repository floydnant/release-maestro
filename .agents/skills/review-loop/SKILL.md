---
name: review-loop
description: Review code and address findings in bounded rounds. Use when the user asks for a review loop or to review and fix findings.
---

# Review loop

Pin the requested outcome and base before round one. In each round, run
[code-review](../code-review/SKILL.md), then pass all findings and the original scope and base
to [address-review](../address-review/SKILL.md) for evaluation, fixes, and verification.

- Default to three rounds total. Round one covers the full requested diff. Later rounds inspect
  fixes, affected consumers, and open findings within scope.
- Extend to five rounds only for security, permissions, authentication, data loss, shared state or
  concurrency, an evidenced blocker that remains open, or an explicit user request.
- Keep a finding ledger in the conversation or ignored `tmp/` notes. Record each finding's round,
  source axis, classification, evidence, disposition, and verification. Keep IDs stable across rounds.
- Within the limit, run another round after any substantive fix, including guidance that changes
  agent behavior. Stop when a round makes no such fixes. Independent follow-ups, declined nits,
  and changes limited to wording or formatting need no further round.
- At the limit, report unresolved findings and verification gaps. Do not claim a clean review
  unless a review of the latest relevant changes supports it.
