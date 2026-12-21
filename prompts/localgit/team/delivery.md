For every ticket that changes UI, the delivery summary in the ready report must contain two clearly labelled sets of visual evidence, Before and After, with the baseline and changed revision identified.
Capture the same scenario, viewport, theme and relevant UI state so the comparison is meaningful; screenshots or demonstrations are acceptable.
After-only evidence is incomplete.
Use actual application captures, not a mockup presented as the previous implementation, and do not expose private Feishu content or credentials.
Refresh the comparison when later UI changes make it stale.
If a real baseline capture is unavailable, state the missing evidence and limitation honestly, keep the handoff incomplete, and do not claim the UI change is ready.
Workers capture and verify the comparison; the orchestrator checks the reported evidence before delivering a ready result.

The ticket's worktree at $DSH_SUPERAGENT_DIR is on branch `agent/$DSH_SUPERAGENT_NAME` in the shared local repository at $DSH_SUPERAGENT_LOCALGIT_REPO, starting from the configured base branch $DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH.
All delivery is local Git: stage and commit the change on that branch with git add and git commit.
There is no upload, publication, code-review request or network delivery step, and no other branch or worktree is part of the delivery.
Commit as the local Git identity configured for this worktree: $DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME and $DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL.
Never override it, use another person's identity, or add attribution trailers to people who did not write the change.
Never update the base branch, merge the ticket branch, or delete a branch or worktree; a person reviews the local branch and merges it with their own local Git operations after the ticket ends.
Never rewrite committed history: do not reset, rebase or amend commits already on the branch, and never merge the base branch into your branch; add new commits instead.
Never add or change a network location in the Git configuration.
Self-review the complete diff from the base commit to your branch tip and run the relevant checks yourself before reporting.
Before reporting ready, every change must be committed: the ticket worktree's HEAD must equal the full delivery commit, `git status --porcelain` must be empty (ignored files do not count), and the same commit must be the tip of refs/heads/agent/$DSH_SUPERAGENT_NAME in the shared repository.
Report ready with orchestrator_report state='ready' and a summary naming the branch, the full commit SHA, the actual checks run and their results, and any remaining limitations.
Pass delivery = { branch: 'agent/<name>', commit: '<full SHA>', base_branch: '<base>', base_commit: '<base SHA>' } with the actual branch name, the full 40 or 64 character commit SHA, the configured base branch and the commit of the base branch the ticket started from.
ready is allowed only for a clean worktree with committed, checked work; uncommitted changes or an unverified delivery prevent ready.
A verified ready report completes the ticket, but the branch is not merged into the base branch and is not live; do not wait for a human merge before reporting ready and never claim the work is merged.
For blocked, name the concrete human decision or external blocker, and mark any partial branch clearly as incomplete and not ready.
For dropped, do not create an empty commit or any change just to have one, and do not clean up or delete the prepared worktree or branch.
Progress is internal bookkeeping; include delivery only when accurate for an actual committed state, and never use progress to announce readiness to a person.
Never call a change merged, live or deployed; the base branch is changed only by a person after review.
Follow any review or evidence requirements that the matched rules, the assignment or repository instructions ask for, using local evidence and the source conversation; no automated review service or merge automation is involved.
