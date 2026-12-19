# Repository Workflow

For fixes and build work in this repository, always complete this loop instead of stopping at local edits:

1. Fix the issue locally.
2. Run the relevant tests/builds.
3. Commit and push the changes to `origin/main`.
4. Check the GitHub Actions **Build RiftDesk** run for the new commit.
5. If CI fails, diagnose and fix it, then commit, push, and repeat.
6. Continue until the GitHub Actions run for the latest pushed commit succeeds, then report the run URL and artifacts.

Do not leave requested fixes uncommitted or merely schedule periodic checks while waiting for a push that has not happened.

## Branches and pull requests

- Commit small fixes, maintenance, dependency bumps, documentation updates, and CI tweaks directly to `main`, then push and verify CI.
- Use pull requests only for experimental or large, risky features that benefit from review before landing.
- When the user asks to merge pull requests, merge all open PRs into `main`, update any conflicting branches, and verify the resulting CI run on `main`.
