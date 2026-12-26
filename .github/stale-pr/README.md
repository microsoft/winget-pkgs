# Stale pull request workflow

This workflow helps manage open pull requests (PRs) that need author feedback.
It finds PRs that have not been updated, warns their authors, and can close PRs
that remain inactive. It also removes a stale label when it finds later activity.

The workflow is defined in
[`stale-pull-requests.yml`](../workflows/stale-pull-requests.yml). It runs every
hour at minute 17 in **mark** mode. A maintainer can also start it manually;
the default mode is **mark**, with options to select another mode. The workflow
runs only on `master` in `microsoft/winget-pkgs`.

## Modes

| Mode | Behavior |
| --- | --- |
| `observe` | Reports what it would do. It does not change PRs. |
| `mark` | Adds stale labels, posts missing warnings, and removes stale labels after activity. It reports closures without closing PRs. |
| `close` | Performs the same actions as `mark` and closes eligible PRs. |

The script requires an explicit mode. Running it without a mode is an error.

## How it works

The script lists open PRs with `Needs-Author-Feedback`, starting with the oldest
update. It skips PRs with `Blocking-Issue`. The script uses GitHub's issue
listing API and filters out issues that are not PRs.

```mermaid
flowchart TD
    A[Restore checkpoint] --> B[List candidate PRs]
    B --> C{Already stale-labeled?}
    C -- No --> D{Updated at least 5 days ago?}
    D -- No --> E[Skip]
    D -- Yes --> F[Mark stale and warn]
    C -- Yes --> G[Read timeline and review comments]
    G --> H{Later activity?}
    H -- Human --> I[Remove stale label]
    H -- Unattributed --> P[Wait or block closure]
    H -- None --> J{Trusted warning present?}
    J -- No --> K[Post missing warning]
    J -- Yes --> L{Warning at least 3 days old?}
    L -- No --> M[Wait]
    L -- Yes --> N[Close PR]
    E --> O[Save progress and report]
    F --> O
    I --> O
    P --> O
    K --> O
    M --> O
    N --> O
```

The diagram shows possible actions. The selected mode controls which actions
the script performs and which it only reports. If the evidence is incomplete,
the script can skip or fail the PR instead of following an action path.

### Marking and warning

- For a PR without `No-Recent-Activity`, the script uses the PR's `updated_at`
  time to check the five-day threshold.
- When marking is enabled, it adds `No-Recent-Activity` before posting a
  warning. This order lets a later run find and repair a missing warning.
- If the warning recheck detects activity or another change after a new label,
  the script leaves the label in place and queues the PR for a later check.
  That check can remove the label or post the missing warning. For a known
  pending label, a timestamp-only unattributed update does not block warning
  repair if the current label cycle and scope are unchanged and there is no
  explicit human activity or uncertain event evidence.
- For a PR that already has the stale label, the script checks the current
  label cycle. A cycle starts when the label is added and ends when it is
  removed. A warning from an earlier cycle does not count.
- A trusted warning must contain the expected warning text. A GitHub Actions
  warning must also contain the hidden workflow marker; a policy-service
  warning must contain its template marker.

### Activity and closure

For a stale-labeled PR, the script reads its timeline and review comments. It
checks for human activity after the current label was added, including comments,
reviews, and other attributable PR changes. It excludes known bot activity and
events that do not show activity needing an author response, such as mentions,
subscriptions, cross-references, deployments, and organization moderation.
An issue update at most 90 seconds after a known bot event is treated as
attributable to that event. Explicit human or unknown events still take
precedence over this timestamp match.

If it finds human activity, it does not warn or close the PR. It reports that
the stale label should be removed, and removes it in `mark` or `close` mode.
For a later update it cannot reliably attribute, it keeps the label and blocks
closure. It also blocks a missing warning except when repairing a known pending
label as described above. Explicit uncertain event evidence is queued for
review; a timestamp mismatch outside the bot-event window is reported and
reconsidered in later scans instead of being continuously retried. When a
trusted warning is less than three days old, a timestamp-only mismatch is
reported as pending with a closure-blocking note. Once the warning reaches
three days, it is reported as closure blocked until the update can be
attributed. If it cannot establish a valid label cycle or activity time, it
skips the PR rather than assuming it is safe to warn or close.

If there is no such activity, a PR can close only after its trusted warning is
at least three days old. The script rechecks the PR and label cycle before a
write and before retrying a rate-limited write.

> [!NOTE]
> GitHub's activity data is not a complete, atomic audit log. For example,
> commit dates do not reliably show when commits were pushed, and a later bot
> update can hide an earlier unrecorded human update. Fuzzy attribution can
> also mistake an unrecorded human update within 90 seconds of a bot event for
> the bot's update, including when deciding to close a PR. The script cannot
> detect every human action.
> A PR can also change between the final check and a write. PRs without
> `Needs-Author-Feedback` are outside this scan; the existing
> [label-management policy](../policies/labelManagement.issueUpdated.yml)
> also handles stale-label cleanup.

## Batch size and progress

`WORKFLOW_BATCH_SIZE` limits actionable PR attempts, not the number of PRs
inspected. The workflow sets it to `50`. An unset value means no action limit;
otherwise it must be a positive integer.

- Marking, warning, and permitted closures count toward the limit, including
  failed attempts. In observe mode, proposed actions count.
- A closure reported in `mark` mode does not count. Removing a stale label
  does not count in any mode.
- Skipped and pending PRs do not count. Once the action limit is reached, the
  scan stops; it does not continue looking for label removals.

The workflow saves progress in an artifact named `stale-pr-checkpoint`. A
checkpoint records the scan position, retries, and PRs that need manual
follow-up. The next run looks for a valid checkpoint on the first page of
artifacts with that name. When a pass reaches the end, the next pass starts
from the beginning.

The checkpoint includes the mode. When the mode changes, scan progress and
ordinary retries reset, but unresolved label, warning, review, and manual
follow-up evidence is retained. Observation does not clear a pending action
merely because it reports what it would do.
Missing or invalid checkpoint data starts a new pass. Download, permission, and
other unexpected errors are reported rather than treated as a missing checkpoint.

Failed PRs can be retried on later runs. Retries take turns with new
candidates, so one group does not always take the next action slot. If a
warning or label removal has an uncertain result, the script may require manual
follow-up instead of repeating the write. It also requires manual follow-up if
a PR with a pending new label leaves the workflow's scope while still labeled.
A pending-label flag is cleared when a trusted warning is found in the current
cycle; unresolved attribution evidence can remain queued separately.
Before posting a warning, the checkpoint records the current label event ID.
If the run stops during that write, the next run checks for a trusted warning
in the same cycle. If it cannot confirm one, it requests manual follow-up rather
than risking a duplicate comment.
Confirmed warning rejections are different: the pending-warning guard is
cleared, so the warning can be safely retried. When resources permit, each run
also rechecks up to ten manual entries, rotating the list for fairness. It
clears an unresolved label or review when the label is absent and no warning
write is uncertain, and clears an uncertain warning only when a trusted warning
is confirmed in the same label cycle. Legacy manual entries without enough
evidence remain manual.

Checkpoints do not make the scan a snapshot. PRs can move between pages while
the scan runs. An interrupted or failed artifact upload can also cause later
runs to repeat work or restart.

## Rate limits and reports

The script checks its GitHub API quota before scanning and during processing.
Before a write, it reserves quota for the expected checks and write, plus a
shutdown margin. It stops when the available quota or workflow deadline does
not allow safe progress. It also limits timeline and review-comment reads to
10 pages each; exceeding a limit fails the PR rather than using incomplete
evidence.

For a confirmed GitHub rate-limit response, the client can wait and retry up
to three times. It honors the response's retry time and stops if the wait
would exceed the deadline. The Actions job has a 60-minute timeout; the script
uses a shorter deadline to leave five minutes for reporting and cleanup.

The workflow log and job summary show outcomes and a Sankey diagram. A
collapsible table below the diagram links to inspected PRs and explains their
determinations. It can also list known unprocessed PRs from the current page.
The summary reports whether the pass completed; an interrupted scan may have
more candidates that were not seen.

## Run locally

Use Node.js 24 and a GitHub token with access to the repository. This example
uses observation mode and does not change PRs:

```powershell
$env:GH_TOKEN = gh auth token
$env:GH_REPOSITORY = 'microsoft/winget-pkgs'
$env:WORKFLOW_BATCH_SIZE = '50'
node .github\stale-pr\stale-pr.js observe
```

The `mark` and `close` modes can change real PRs. Use them only when those
changes are intended. Locally, set `CHECKPOINT_PATH` to save and reuse a
checkpoint file; if it is unset, each invocation starts without saved progress.

Run the unit tests from the repository root:

```powershell
npm --prefix .github\stale-pr test
```
