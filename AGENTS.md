# Repository Workflow

For fixes and build work in this repository, always complete this loop instead of stopping at local edits:

1. Fix the issue locally.
2. Run the relevant tests/builds.
3. Commit and push the changes to `origin/main`.
4. Check the GitHub Actions **Build RiftDesk** run for the new commit.
5. If CI fails, diagnose and fix it, then commit, push, and repeat.
6. Continue until the GitHub Actions run for the latest pushed commit succeeds, then report the run URL and artifacts.

Do not leave requested fixes uncommitted or merely schedule periodic checks while waiting for a push that has not happened.
