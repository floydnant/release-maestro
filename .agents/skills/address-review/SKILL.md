---
name: address-review
description: Validate and fix supplied code review findings. Use when asked to address review feedback.
---

# Address review

Validate each finding against the current code, scope, and repository constraints before fixing it.

- Record whether each finding is valid and worth addressing. Explain rejected findings and deliberate
  deferrals with evidence. Respect ADR constraints and report conflicts before implementing.
- Fix accepted findings with the smallest coherent change. Correct the owning rule and affected
  callers when needed, using [codebase-design](../codebase-design/SKILL.md#during-implementation).
- Follow [verification-loop](../verification-loop/SKILL.md) for the affected behavior. Mark a finding
  resolved only after the fix and relevant verification; distinguish an unverified fix from a pass.
- Report each finding's disposition and any remaining gaps. Keep unrelated cleanup out of scope.
