---
name: file-pr
description: File a PR for completed work, then follow its CI and review comments. Use when asked to open or file a PR.
---

# File PR

- Run [review-loop](../review-loop/SKILL.md) on the change. Validate findings against the code and
  the user's intent, address those worth fixing, and verify the result within the loop's round limit. If the change belongs to a
  dependent set of PRs, use [github-stack](../github-stack/SKILL.md) to maintain the native stack.
- Before creating or editing the PR body, read [the repository template](../../../.github/pull_request_template.md).
  Fill the required parts, replace the issue placeholder, distinguish closing from related issues,
  and remove instructions and empty optional sections.
- Submit the complete body through the available PR tool or `github-stack`. With GitHub CLI, pass
  a temporary Markdown file with `--body-file`. Supplying a body bypasses the template.
  When screenshots or a recording help demonstrate the change, follow
  [PR evidence](../../../docs/testing.md#pr-evidence) to attach them directly to the GitHub PR
  under `## Evidence` during creation or after submission.
- Watch CI and review comments. Validate each comment, address actionable ones, and repeat after
  pushing fixes. Replace any evidence that no longer shows the changed behavior. Finish when CI
  passes and the available actionable comments are resolved. Report any review still pending.
