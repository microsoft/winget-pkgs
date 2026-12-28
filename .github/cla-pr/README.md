# CLA pull request workflow

The [CLA workflow](../workflows/cla-pull-requests.yml) runs hourly at minute 43,
only on `master` in `microsoft/winget-pkgs`. Scheduled runs and manual dispatches
default to **observe**. The existing stale-PR workflow is independent and unchanged.

## Modes and action limit

| Mode | Remove signed CLA labels | Add overdue label and warning | Close overdue PRs |
| --- | --- | --- | --- |
| `observe` | Dry run | Dry run | Dry run |
| `cleanup` | Yes | Dry run | Dry run |
| `mark` | Yes | Yes | Dry run |
| `close` | Yes | Yes | Yes |

The CLI requires an explicit mode. Mutation modes also require a durable
`CHECKPOINT_PATH`. Maintainers can roll out cleanup, marking, and closure
separately; the workflow never promotes its own default.

`WORKFLOW_BATCH_SIZE` is initially `150`. It limits actionable PR attempts,
including failed attempts and proposed actions in every mode. A label plus
warning is one action, as is removing both CLA labels. A warning repair or
proposed closure also counts. Skips, unknown evidence, young unsigned PRs, and
waiting for a warning deadline do not count.

After the final admitted action finishes or is safely deferred, scanning stops:
no more candidate pages, CLA checks, or manual rechecks are read. Only local
reporting, checkpoint persistence, and artifact handling remain. Later runs
resume the scan. Remove the environment entry entirely to disable the cap.
An empty string, zero, negative number, fraction, or invalid integer is an error,
not an unlimited or default value.

## Evidence and lifecycle

The workflow scans open PRs with `Needs-CLA`, including recently created PRs,
and then scans `Needs-CLA-Overdue` for signed-label cleanup. Duplicate candidates
are inspected once per run. `Blocking-Issue` is not an exemption.

The current PR head must have a `license/cla` check from the Microsoft GitHub
Policy Service app (ID `95686`, slug `microsoft-github-policy-service`):

- **Signed:** the latest trusted check is `completed` with conclusion `success`.
- **Unsigned:** the latest trusted check is `queued`, its conclusion and
  completion time are `null`, and its output title is exactly
  `Contributor License Agreement is not agreed yet.`
- **Unknown:** everything else, including no check, a failed check, arbitrary
  pending states, conflicting evidence, a different app/head, or incomplete data.
  Unknown evidence never permits PR mutations.

The unsigned state was verified against
[microsoft/winget-pkgs#507347](https://github.com/microsoft/winget-pkgs/pull/507347).
A queued check never authorizes label removal. Old successful checks cannot
override a newer pending or unknown check. Legacy commit statuses are not used.

```mermaid
flowchart TD
    A[Inspect current-head CLA check] --> B{Evidence}
    B -->|Signed| C[Remove overdue label then Needs-CLA]
    B -->|Unknown| D[Report without mutations]
    B -->|Unsigned| E{Open with Needs-CLA for at least 5 days?}
    E -->|No| D
    E -->|Yes| F{Trusted current-cycle warning?}
    F -->|No| G[Add overdue label and post warning]
    F -->|Yes| H{Warning at least 3 days old?}
    H -->|No| I[Wait]
    H -->|Yes| J[Recheck evidence and close]
```

The selected mode gates every action in this diagram.

Five days is measured from `created_at`, using elapsed UTC time, while the PR
is currently open. Reopening does not reset creation age. The three-day period
starts at the actual warning comment, never the label timestamp or a simulated
warning. A routine CLA reminder is not a closure warning.

Human comments, bot reminders, reviews, commits, and other activity do not reset
either clock. A changed head requires fresh current-head evidence. Both CLA
label cycles must remain unchanged; removing and reapplying a label invalidates
an earlier warning. The workflow recognizes only its trusted GitHub Actions bot
comments with the exact warning body, versioned cycle identity, and marker.
Edited, duplicated, or malformed workflow warnings block warning/closure rather
than authorizing a replacement. Confirmed warning identities remain checkpointed;
deleting one also blocks reposting or closure in that same lifecycle.

Signed cleanup removes `Needs-CLA-Overdue` first so an interruption cannot strand
it after `Needs-CLA` disappears. It removes no unrelated labels. An overdue-only
unsigned PR is reported, not warned or closed. The author-agreement and moderator
CLA-signed policy handlers also remove both labels.

## Safety and checkpoint recovery

The client uses bounded complete pagination, observed API quota, paced writes,
and bounded retries for explicit throttling only. PR state, head, CLA evidence,
and relevant label/warning identity are rechecked before writes and retries.
The job has a 60-minute timeout with five minutes reserved for reporting/upload;
individual HTTP requests are also bounded.

A checkpoint named `cla-pr-checkpoint` records scan phase/cursor, equal-timestamp
identities, retry/fresh fairness, and unresolved write intents. The next run
resumes remaining candidates; a completed pass wraps. Candidate membership can
change during pagination, so this is not a snapshot. Later complete passes
revisit candidates that moved between pages. Ordering anomalies reset unsafe
progress rather than trusting a cursor that could strand PRs.

The action intent is saved before writes, including warning identity before a
comment POST. A definite rejection can be retried. A lost response is reconciled
against live evidence, never blindly replayed. A label added without a warning
can be repaired later; it does not authorize closure. An unresolved warning
blocks reposting and closure but does not prevent verified signed-label cleanup.
Mode changes retain unresolved evidence, including when observation only reports
a proposed action. Retry and fresh candidates alternate fairly; manual entries
rotate through the retry queue.

Artifact discovery verifies workflow, repository, branch, head, run, and attempt.
It refuses an expired/invalid checkpoint, an ambiguous rerun, or falling back
past a run that could have mutated PRs without uploading its checkpoint. A run
whose processor was explicitly skipped can be passed over safely. Discovery is
bounded to the most recent 100 artifacts/runs; exceeding the safe recovery window
requires maintainer attention. Corrupt/missing expected files and disk failures
also fail closed. Restored state is not re-uploaded as if this run had saved it.

For manual recovery, first stop mutation-enabled runs. Inspect the failed run,
its checkpoint and logs, and live PR timelines/checks. Reconcile each pending
intent with the current label cycle; do not delete recovery state merely to
retry a warning. Reestablish a verified checkpoint with matching producer
metadata through a reviewed recovery change, then resume observation before
enabling mutations. Checkpoints are not permanent backups: artifact expiry or
upload loss may require this procedure.

> [!NOTE]
> GitHub does not provide an atomic transaction spanning CLA checks, labels,
> comments, and closure. A PR can change between the last read and a write.
> Checkpointing and final guards reduce that race; they cannot eliminate it.

## Reports and local tests

Every processing run logs a Sankey graph and linked determination table and
writes the Actions job summary. Empty/setup-error runs use a flowchart instead.
Reports distinguish real/proposed actions, unknown evidence, waiting, errors,
manual follow-up, and known unprocessed PRs. Incomplete passes explicitly warn
that unseen candidates may remain. Large tables are truncated only in the job
summary; the complete report remains in the log and `cla-pr-report` artifact.
The workflow appends the checkpoint-upload outcome after processing.

Use Node.js 24:

```powershell
npm --prefix .github\cla-pr test
npm --prefix .github\stale-pr test
```

For a read-only local run:

```powershell
$env:GH_TOKEN = gh auth token
$env:GH_REPOSITORY = 'microsoft/winget-pkgs'
$env:WORKFLOW_BATCH_SIZE = '150'
$env:CHECKPOINT_PATH = Join-Path $env:TEMP 'cla-pr-local\checkpoint.json'
node .github\cla-pr\cla-pr.js observe
```

Use separate checkpoint paths for independent scans. Never run mutation modes
as a validation shortcut. The local test suite uses mocked APIs and does not
need a GitHub token, matching the existing stale-PR package's test setup.
