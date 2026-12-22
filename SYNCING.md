# Syncing upstream

T3-iii follows [pingdotgg/t3code](https://github.com/pingdotgg/t3code) `main` through merge commits, so every upstream commit keeps its original ID and stays an ancestor of this fork's `main`. Never squash or rebase an upstream sync. Both rewrite upstream commits.

## Which files are ours

- `README.md` replaces upstream's README. `UPSTREAM.md` holds upstream's README. When an upstream change to `README.md` conflicts, keep ours and apply the upstream change to `UPSTREAM.md`.
- `SYNCING.md` and `.github/workflows/fork-ci.yml` exist only downstream.
- Upstream workflows that would run here on pull requests, pushes, schedules or workflow runs, and need Blacksmith runners or upstream-only infrastructure, carry a `github.repository == 'pingdotgg/t3code'` guard. Keep those guards through conflicts.
- In each sync, check every new or changed upstream workflow. For each one, look at:
  - its triggers
  - its runners
  - its secrets
  - deploy and release steps

  Guard anything that would now run here.

## Sync

1. Pin the batch to one upstream commit, and don't chase newer commits mid-batch. Add the remote once with `git remote add upstream https://github.com/pingdotgg/t3code.git`, then:

   ```sh
   git fetch origin
   git fetch upstream main
   git switch -c sync/upstream-<short-sha> origin/main
   node apps/server/scripts/check-nightly-migrations.ts
   git merge --no-ff <upstream-sha>
   ```

   Run the migration check with the pinned Node version after installing workspace dependencies. It compares the working tree’s registered migration IDs and names with the newest upstream nightly tag, without opening a database. A nonzero exit means the fork is behind, the histories disagree, or the comparison failed. Check the first difference before choosing the sync commit. If the tag is missing locally, fetch it from upstream and rerun the check.

   Run it again after merging. If a newer nightly appeared during the sync, report the gap and keep that update separate. Never open a newer database with an older build. Restore a saved copy from before the upgrade to roll back.

   Commit as your public GitHub handle and noreply address. Put downstream docs or fixes in separate commits after the merge.

2. Check the merged change against the previous `main` with `vp run check:changed origin/main`. Then run the server suites listed in the `focused` job of `.github/workflows/fork-ci.yml`. Fork CI runs both on the PR. Test the affected integration surfaces even when the merge has no conflicts.

3. Open a PR into `JustYannicc/T3-iii:main`. If `main` moves first, merge `origin/main` into the sync branch rather than rewriting the pushed branch. Land only after Fork CI passes, and only while `origin/main` is an ancestor of the PR head. Land with a non-forced fast-forward of `main` to the exact reviewed head: `git push origin <pr-head-sha>:main`.

   GitHub's merge button won't do here:
   - Merge adds a commit authored with the account's display name.
   - Squash and rebase rewrite upstream commits.

4. Verify the sync, then list what this fork still changes:

   ```sh
   git fetch origin
   git merge-base --is-ancestor <upstream-sha> origin/main
   git diff --stat <upstream-sha> origin/main
   git log --oneline --no-merges <upstream-sha>..origin/main
   ```

   Drop a downstream patch once upstream covers it, and prove that with the same tests.

## Rollback

- **Before landing:** close the PR and delete the branch. `main` is untouched.
- **After landing:** revert the sync through a PR with `git revert -m 1 <merge-sha>`. Never force-push `main`. If you re-merge that upstream range later, revert the revert first. Otherwise Git treats those commits as already merged.
