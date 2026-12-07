---
name: file-pr
description: File a PR for completed work, then follow its CI and review comments. Use when asked to open or file a PR.
---

# File PR

- Run [review-loop](../review-loop/SKILL.md) on the change. Validate findings against the code and
  the user's intent, address those worth fixing, and verify the result within the loop's round limit. If the change belongs to a
  dependent set of PRs, use [github-stack](../github-stack/SKILL.md) to maintain the native stack.
- When a user-visible or interactive change would benefit from direct evidence, record screenshots
  or a screen recording. Post the evidence to related Linear tickets through the MCP, following
  [issue-tracker.md](../../../docs/agents/issue-tracker.md). If there is no related ticket, attach it
  to the PR using an available attachment tool. Link recorded evidence under `## Evidence` in the PR
  description. Keep captures in ignored `tmp/`, outside Git. When later edits change the demonstrated
  behavior, capture it again and replace stale links in the PR body. If attachment is unavailable,
  report the gap and provide the local artifact path instead of a link reviewers cannot access.
  Skip this step when it adds no useful proof.
- Before creating or editing the PR body, read [the repository template](../../../.github/pull_request_template.md).
  Fill the required parts, replace the issue placeholder, distinguish closing from related issues,
  and remove instructions and empty optional sections. Prepare the complete body before submitting
  it through the available PR tool or `github-stack`. When using GitHub CLI, pass a temporary
  Markdown file with `--body-file`; supplying a body bypasses the template. Watch CI and review comments. Validate each comment, address
  actionable ones, and repeat after pushing fixes. Finish when CI passes and the available actionable
  comments are resolved; report any review still pending.
