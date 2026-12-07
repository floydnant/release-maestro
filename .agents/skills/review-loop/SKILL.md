---
name: review-loop
description: Review code and address findings in bounded rounds. Use when the user asks for a review loop or to review and fix findings.
---

# Review loop

Run [code-review](../code-review/SKILL.md), then
[address-review](../address-review/SKILL.md), until no actionable findings remain or the round limit is reached.
Invoking this skill authorizes fixes within the requested scope.

- Default to three rounds total. Round one covers the full requested diff. Later rounds inspect
  fixes, affected consumers, and open findings, preserving the original base and scope.
- Extend to five rounds only for security, permissions, authentication, data loss, shared state or
  concurrency, an evidenced blocker that remains open, or an explicit user request.
- Keep a finding ledger in the conversation or ignored `tmp/` notes. Record each finding's round,
  source axis, evidence, disposition, and verification. Keep IDs stable across rounds.
- Stop early when only nits remain. Declined nits and comment, documentation, or formatting-only
  fixes need no further round. If guidance changes agent behavior, recheck that behavior.
- At the limit, report unresolved findings and verification gaps. Do not claim a clean review
  unless a review of the latest relevant changes supports it.
