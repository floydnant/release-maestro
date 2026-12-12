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
  For screenshots and recordings, follow [PR evidence](#pr-evidence) when creating or updating the PR.
- Watch CI and review comments. Validate each comment, address actionable ones, and repeat after
  pushing fixes. Replace any evidence that no longer shows the changed behavior. Finish when CI
  passes and the available actionable comments are resolved. Report any review still pending.

## PR evidence

When screenshots or a recording help demonstrate a change, attach them directly to the GitHub PR
under `## Evidence`. Keep captures and the temporary PR body in ignored `tmp/`. Omit the section
when there is nothing useful to show.

Reference each capture relative to the body file using `![Descriptive label](<filename>)`.
For `tmp/scan.png` next to `tmp/pr.md`, use `scan.png` as the filename. Pass `--attach` once per file.
GitHub CLI uploads each image or video and rewrites the matching reference to the GitHub URL.
Use descriptive alt text for images. Videos render as players, so put captions in the body
and pass the video path without an alt text suffix.

```sh
gh pr create --body-file tmp/pr.md --attach tmp/scan.png
```

For an existing PR, including one opened with `gh stack submit`, set `pr` to its number and
start from the current GitHub body to preserve other edits. If the behavior changed, capture it
again. Replace only the outdated references and submit the full body with the new files.
Running `gh pr edit --attach` alone appends the upload and leaves the old evidence in place.

```sh
gh pr view "$pr" --json body --jq .body > tmp/pr.md
# Edit tmp/pr.md to reference the new capture before submitting it.
gh pr edit "$pr" --body-file tmp/pr.md --attach tmp/scan.png
```

Check the published body for missing uploads, local paths, and stale references. A partial upload
can still create or update the PR. Retry missing attachments on that PR. If an upload remains
blocked, report the gap and the local path in chat and leave local paths out of the PR.
