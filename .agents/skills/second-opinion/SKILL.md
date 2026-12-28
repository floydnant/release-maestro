---
name: second-opinion
description: Consider another vendor's perspective when choosing an architecture, changing shared contracts or data formats, revisiting a failed fix, or checking your work for regressions. Use when asked for a second opinion.
---

# Second opinion

Honor explicit requests. Otherwise, even when confident, ask what could go wrong if your main
assumption is false. Consult another vendor if the answer could change your next step and a
direct check or project rule can't settle it.

- **Design.** What would make this approach fail, and which alternative avoids it?
- **Diagnosis.** What else explains the observations, and what test would distinguish it?
- **Review.** What input or sequence could break the fix while the tests still pass?

Give one advisor the goal, constraints and evidence without leading with your conclusion.
Ask one focused question. Require a read-only answer without further delegation.
Verify any claim that would change your decision.

Prefer a native cross-vendor subagent. If unavailable, use the other vendor's CLI in read-only mode.

- From Codex, ask Claude Opus at high effort.
- From Claude, ask Codex Astra at xhigh effort.

Run `usage` before and after each consultation. Check only the advisor's account, such as `.codex-work`.
Skip the call if a window is exhausted or you can't stay within a user-set limit.

For autonomous calls, continue locally if you can't verify the advisor's usage. Skip by default
if any window is at least 90% used or usage is 10 percentage points or more ahead of elapsed
time. If other work is active on that account, use 85% and 5 points instead.

If the user pairs this with [code-review](../code-review/SKILL.md), keep the findings verbatim
under a separate heading with the harness and model.
