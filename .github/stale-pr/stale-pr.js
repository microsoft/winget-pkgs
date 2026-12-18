import { pathToFileURL } from 'node:url';
import { appendFile } from 'node:fs/promises';
import { createClient, MAX_RETRIES } from './github-client.js';

// Labels define the policy scope; markers identify comments created by this workflow.
const DAY = 24 * 60 * 60 * 1000;
const FEEDBACK = 'Needs-Author-Feedback';
const STALE = 'No-Recent-Activity';
const BLOCKING = 'Blocking-Issue';
const MARKER = '<!-- winget-stale-pr-warning -->';
const WARNING = 'This pull request has been automatically marked as stale because it has been marked as requiring author feedback but has not had any recent activity. It will be closed if no further activity occurs **within 3 days of this comment**.';
const POLICY_BOT = 77245923;
const ACTIONS_BOT = 41898282;
const TIMELINE_PAGE_LIMIT = 10;
// Budget for timeline reads, state checks, writes, and retry attempts before processing a PR.
const MAX_ATTEMPTS = MAX_RETRIES + 1;
const MAX_STATE_READS = 12;
const MAX_WRITE_REQUESTS = 3;
const MAX_TIMELINE_READS = 3 + MAX_RETRIES;
const REQUESTS_PER_PR = (MAX_STATE_READS + MAX_TIMELINE_READS * TIMELINE_PAGE_LIMIT + MAX_WRITE_REQUESTS) * MAX_ATTEMPTS;
const OBSERVE_REQUESTS_PER_PR = (2 + TIMELINE_PAGE_LIMIT) * MAX_ATTEMPTS;
const CHECK_INTERVAL = 10;

// Invalid timestamps are not old enough, so missing or malformed dates fail closed.
function oldEnough(timestamp, days, now) {
  const time = Date.parse(timestamp);
  return Number.isFinite(time) && time <= now - days * DAY;
}

// GitHub returns labels as objects, and a missing labels array is treated as empty.
function hasLabel(issue, name) {
  return issue.labels?.some(label => label.name === name) === true;
}

// Check the common open-PR, feedback, exclusion, and inactivity requirements.
export function eligible(issue, days, now) {
  return issue.state === 'open' && !!issue.pull_request &&
    hasLabel(issue, FEEDBACK) && !hasLabel(issue, BLOCKING) &&
    oldEnough(issue.updated_at, days, now);
}

// Find a trusted warning in the current label cycle.
export function markerState(events) {
  let labelAdded = false;
  let warning = null;
  for (const event of events) {
    if (event.label?.name === STALE && event.event === 'labeled') {
      labelAdded = true;
      warning = null;
    } else if (event.label?.name === STALE && event.event === 'unlabeled') {
      labelAdded = false;
      warning = null;
    } else if (labelAdded && event.event === 'commented') {
      const body = event.body ?? '';
      const trustedAction = event.actor?.id === ACTIONS_BOT && body.includes(MARKER);
      const trustedPolicy = event.actor?.id === POLICY_BOT &&
        body.includes('###### Template: msftbot/noRecentActivity');
      if (!warning && (trustedAction || trustedPolicy) && body.includes(WARNING)) {
        warning = event.created_at;
      }
    }
  }
  return { labelAdded, warning };
}

// Validate the mention before constructing the trusted, machine-identifiable warning.
export function warningBody(login) {
  if (!/^[a-z0-9][a-z0-9-]{0,38}(?:\[bot\])?$/i.test(login ?? '')) {
    throw new Error('Invalid pull request author login');
  }
  return `Hello @${login},\n\n${WARNING}\n\n${MARKER}\n\n###### Template: msftbot/noRecentActivity`;
}

// A warning or closure requires the PR to remain open, in scope, and stale-labeled.
function validStaleIssue(issue) {
  return issue.state === 'open' && !!issue.pull_request &&
    hasLabel(issue, FEEDBACK) && !hasLabel(issue, BLOCKING) && hasLabel(issue, STALE);
}

async function readTimeline(client, path) {
  // An incomplete timeline cannot establish that a warning or later activity is absent.
  return client.pages(`${path}/timeline`, { maxPages: TIMELINE_PAGE_LIMIT });
}

// Post a missing warning only if the inspected state is still current.
// Reconcile an ambiguous response against trusted timeline evidence without blindly posting again.
async function postWarning(client, path, issue) {
  // Recheck the label cycle and issue snapshot immediately before posting or retrying.
  async function check() {
    const state = markerState(await readTimeline(client, path));
    const current = await client.request(path);
    return validStaleIssue(current) && current.updated_at === issue.updated_at &&
      state.labelAdded && !state.warning;
  }
  if (!await check()) return 'skipped';
  try {
    await client.request(`${path}/comments`, {
      method: 'POST',
      body: { body: warningBody(issue.user?.login) },
      beforeRetry: async () => {
        if (!await check()) throw new Error('PR changed before retrying warning');
      },
    });
  } catch (error) {
    if (error.ambiguousWrite) {
      // A trusted new warning confirms success; its absence is not proof the write failed.
      try {
        const latest = await client.request(path);
        const latestState = markerState(await readTimeline(client, path));
        if (validStaleIssue(latest) && latestState.labelAdded && latestState.warning) return 'warned';
      } catch (recheckError) {
        if (recheckError.rateLimited) {
          recheckError.message += `; warning outcome unresolved for ${client.pullUrl(issue.number)}; manual follow-up required`;
          throw recheckError;
        }
        // The outcome remains unknown; do not repeat the comment.
      }
    }
    error.message += `; warning outcome unresolved for ${client.pullUrl(issue.number)}; manual follow-up required`;
    throw error;
  }
  return 'warned';
}

// Refresh the issue and the evidence for the current label cycle before closing.
async function closureSnapshot(client, path) {
  const state = markerState(await readTimeline(client, path));
  const issue = await client.request(path);
  return { issue, state };
}

function canClose(issue, state, warning, now) {
  return validStaleIssue(issue) && eligible(issue, 3, now) && state.labelAdded &&
    state.warning === warning && oldEnough(warning, 3, now);
}

// Capture the issue and, for labeled PRs, its current warning cycle.
async function inspectPullRequest(client, path, now) {
  const issue = await client.request(path);
  if (issue.state !== 'open' || !issue.pull_request || !hasLabel(issue, FEEDBACK) ||
      hasLabel(issue, BLOCKING)) return null;

  if (!hasLabel(issue, STALE)) {
    if (!eligible(issue, 5, now)) {
      return Number.isFinite(Date.parse(issue.updated_at)) ? { notStale: true } : null;
    }
    const current = await client.request(path);
    if (current.updated_at !== issue.updated_at || !eligible(current, 5, now) ||
        hasLabel(current, STALE)) return null;
    return { issue: current, state: null };
  }

  const events = await readTimeline(client, path);
  const current = await client.request(path);
  if (current.updated_at !== issue.updated_at || !validStaleIssue(current)) return null;
  return { issue: current, state: markerState(events) };
}

// Decide without writing; the mutation helpers independently recheck before writes.
export function decideAction(snapshot, now) {
  if (!snapshot || snapshot.notStale) return 'skipped';
  const { issue, state } = snapshot;
  if (!state) return 'mark';
  if (!state.labelAdded) return 'skipped';
  if (!state.warning) return 'warn';
  if (!oldEnough(state.warning, 3, now) || !eligible(issue, 3, now)) return 'pending';
  return 'close';
}

async function markPullRequest({ client, path, number, now, mode, log }, current) {
  const url = client.pullUrl(number);
  warningBody(current.user?.login);
  log(`${mode === 'observe' ? '[Dry Run] ' : ''}Marking stale PR - ${url}`);
  if (mode === 'observe') return 'marked';
  try {
    // Apply the label first so a later run can identify an incomplete warning.
    await client.request(`${path}/labels`, {
      method: 'POST',
      body: { labels: [STALE] },
      beforeRetry: async () => {
        const latest = await client.request(path);
        if (latest.updated_at !== current.updated_at || !eligible(latest, 5, now) || hasLabel(latest, STALE)) {
          throw new Error('PR changed before retrying stale label');
        }
      },
    });
  } catch (error) {
    error.message += `; label outcome unresolved for ${url}; check before retrying`;
    throw error;
  }
  try {
    const labeledIssue = await client.request(path);
    const result = await postWarning(client, path, labeledIssue);
    if (result !== 'warned') throw new Error('Warning not posted');
  } catch (error) {
    error.message += `; label applied but warning may be missing for ${url}; manual follow-up required`;
    throw error;
  }
  return 'marked';
}

async function warnPullRequest({ client, path, number, mode, log }, issue) {
  warningBody(issue.user?.login);
  log(`${mode === 'observe' ? '[Dry Run] ' : ''}Warning stale PR - ${client.pullUrl(number)}`);
  return mode === 'observe' ? 'warned' : postWarning(client, path, issue);
}

async function closePullRequest({ client, path, number, now, mode, log }, { issue: current, state }) {
  const { warning } = state;
  const url = client.pullUrl(number);
  log(`${mode !== 'close' ? '[Dry Run] ' : ''}Closing stale PR - ${url}`);
  if (mode !== 'close') return 'closed';
  const snapshot = await closureSnapshot(client, path);
  if (snapshot.issue.updated_at !== current.updated_at ||
      !canClose(snapshot.issue, snapshot.state, warning, now)) return 'skipped';
  try {
    await client.request(`/pulls/${number}`, {
      method: 'PATCH',
      body: { state: 'closed' },
      beforeRetry: async () => {
        const latest = await closureSnapshot(client, path);
        if (!canClose(latest.issue, latest.state, warning, now) ||
            latest.issue.updated_at !== snapshot.issue.updated_at) throw new Error('PR changed before retrying closure');
      },
    });
  } catch (error) {
    if (error.ambiguousWrite) {
      // The desired state may already have been applied despite a lost response.
      try {
        const latest = await client.request(path);
        if (latest.state === 'closed') return 'closed';
        error.message += '; PR remains open';
      } catch (recheckError) {
        if (recheckError.rateLimited) {
          recheckError.message += `; closure outcome unresolved for ${url}; manual follow-up required`;
          throw recheckError;
        }
      }
    }
    error.message += `; closure outcome unresolved for ${url}; manual follow-up required`;
    throw error;
  }
  return 'closed';
}

// Observe never writes; mark can label and warn; close also permits closure.
export async function processPullRequest(client, number, now = Date.now(), mode = 'observe', log = console.log, details = {}) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number');
  if (!['observe', 'mark', 'close'].includes(mode)) throw new Error('Invalid mode');
  const path = `/issues/${number}`;
  const context = { client, path, number, now, mode, log };
  const snapshot = await inspectPullRequest(client, path, now);
  // Keep the existing skipped outcome while reporting confirmed recent activity separately.
  if (snapshot?.notStale) details.notStale = true;
  switch (decideAction(snapshot, now)) {
    case 'mark': return markPullRequest(context, snapshot.issue);
    case 'warn': return warnPullRequest(context, snapshot.issue);
    case 'close': return closePullRequest(context, snapshot);
    case 'pending': return 'pending';
    default: return 'skipped';
  }
}

// An unset batch size means all candidates; reject zero, fractions, and unsafe integers.
export function parseBatchSize(value) {
  if (value === undefined) return Infinity;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('WORKFLOW_BATCH_SIZE must be a positive integer');
  }
  return Number(value);
}

function formatSummary(mode, counts, { notStale, prErrors, searchComplete }) {
  const marked = mode === 'observe' ? 'Would mark' : 'Did mark';
  const warned = mode === 'observe' ? 'Would warn' : 'Did warn';
  const closed = mode === 'close' ? 'Did close' : 'Would close';
  const alreadyMarked = counts.warned + counts.pending + counts.closed;
  const stale = counts.marked + alreadyMarked;
  const edges = [
    ['Candidates', 'Not stale', notStale],
    ['Candidates', 'Stale', stale],
    ['Candidates', 'Skipped', counts.skipped - notStale],
    ['Candidates', 'Errors', prErrors],
    ['Candidates', 'Unprocessed', counts.unprocessed],
    ['Stale', marked, counts.marked],
    ['Stale', 'Already marked', alreadyMarked],
    ['Already marked', warned, counts.warned],
    ['Already marked', 'Pending', counts.pending],
    ['Already marked', closed, counts.closed],
  ].filter(([, , count]) => count > 0);
  const colors = {
    Candidates: '#2563eb', 'Not stale': '#4b5563', Stale: '#7c3aed', Skipped: '#6b7280',
    Errors: '#dc2626', Unprocessed: '#9ca3af', [marked]: '#86efac',
    'Already marked': '#c4b5fd', [warned]: '#67e8f9', Pending: '#facc15', [closed]: '#fb923c',
  };
  const candidateCount = searchComplete ? counts.candidates : 'unknown (search incomplete)';
  let summary = `## Stale pull request summary\n\nMode: ${mode}\n\nCandidates: ${candidateCount}\n\n`;
  if (edges.length) {
    const config = Object.entries(colors).map(([name, color]) => `      ${name}: "${color}"`).join('\n');
    summary += `\`\`\`mermaid\n---\nconfig:\n  sankey:\n    showValues: true\n    linkColor: target\n` +
      `    nodeColors:\n${config}\n---\nsankey-beta\n${edges.map(edge => edge.join(',')).join('\n')}\n\`\`\`\n\n`;
  }
  if (counts.errors > prErrors) summary += `Run-level errors: ${counts.errors - prErrors}\n\n`;
  if (counts.unprocessed) summary += 'Processing stopped before all candidates were processed.\n\n';
  return summary;
}

// Select the oldest feedback-labeled PRs, budget quota, process them, and publish counts.
// Individual failures are collected, but unresolved rate limiting stops further processing.
export async function run(client, now = Date.now(), {
  mode = 'observe', batchSize = Infinity, summaryPath, log = console.log,
} = {}) {
  if (!['observe', 'mark', 'close'].includes(mode)) throw new Error('Invalid mode');
  if (batchSize !== Infinity && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
    throw new Error('Invalid batch size');
  }
  const counts = { candidates: 0, skipped: 0, pending: 0, marked: 0, warned: 0, closed: 0, errors: 0, unprocessed: 0 };
  const summaryCounts = { notStale: 0, prErrors: 0, searchComplete: false };
  try {
    const initial = await client.rateLimit();
    log(`Core API requests remaining before search: ${initial}`);
    if (initial < 1) throw new Error('Insufficient core API quota for candidate search');
    const items = await client.pages(
      `/issues?state=open&labels=${encodeURIComponent(FEEDBACK)}&sort=updated&direction=asc`,
      {
        perPage: Math.min(100, batchSize),
        stop: results => results.filter(item => item.pull_request).length >= batchSize,
        beforePage: async page => {
          if (page > 1 && await client.rateLimit() < 1) throw new Error('Insufficient core API quota for candidate search');
        },
      },
    );
    // The issues endpoint returns issues as well as PRs; the batch limit applies only to PRs.
    const candidates = items.filter(item => item.pull_request).slice(0, batchSize);
    summaryCounts.searchComplete = true;
    counts.candidates = candidates.length;
    counts.unprocessed = candidates.length;
    let remaining = await client.rateLimit();
    // Observation needs fewer requests because it does not write or reconcile writes.
    const requestBudget = mode === 'observe' ? OBSERVE_REQUESTS_PER_PR : REQUESTS_PER_PR;
    const ceiling = Math.floor(remaining / requestBudget);
    log(`Core API requests remaining after search: ${remaining}; processing ceiling: ${ceiling} PRs (${requestBudget} requests per PR)`);
    const limit = Math.min(candidates.length, ceiling);
    for (let index = 0; index < candidates.length; index++) {
      if (index >= limit) throw new Error('Insufficient core API quota for next batch');
      if (index % CHECK_INTERVAL === 0) {
        if (index > 0) remaining = await client.rateLimit();
        const nextBatch = Math.min(CHECK_INTERVAL, candidates.length - index, limit - index);
        log(`Core API quota check: ${remaining} remaining; next batch: ${nextBatch} PRs`);
        if (nextBatch < 1 || remaining < nextBatch * requestBudget) {
          throw new Error('Insufficient core API quota for next batch');
        }
      }
      const issue = candidates[index];
      try {
        const details = {};
        const result = await processPullRequest(client, issue.number, now, mode, log, details);
        counts[result]++;
        if (result === 'skipped' && details.notStale) summaryCounts.notStale++;
        log(`#${issue.number}: ${result}`);
      } catch (error) {
        counts.errors++;
        summaryCounts.prErrors++;
        console.error(`#${issue.number}: ${error.message}`);
        if (error.rateLimited || error.status === 429) throw error;
      } finally {
        counts.unprocessed--;
      }
    }
    if (counts.errors) throw new Error(`${counts.errors} pull request(s) failed`);
  } catch (error) {
    if (!counts.errors) counts.errors++;
    throw error;
  } finally {
    // Publish the summary even when processing fails or stops because of throttling.
    const summary = formatSummary(mode, counts, summaryCounts);
    log(summary);
    if (summaryPath) await appendFile(summaryPath, summary);
  }
  return counts;
}

// Run the CLI only when invoked directly, not when imported by the test suite.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1 || !['observe', 'mark', 'close'].includes(args[0])) {
      throw new Error('Usage: node stale-pr.js <observe|mark|close>');
    }
    const deadline = process.env.WORKFLOW_DEADLINE === undefined ? Infinity : Number(process.env.WORKFLOW_DEADLINE);
    if (deadline !== Infinity && (!Number.isSafeInteger(deadline) || deadline <= 0)) throw new Error('Invalid workflow deadline');
    await run(createClient(process.env.GH_TOKEN, process.env.GH_REPOSITORY, fetch, { deadline }), Date.now(), {
      mode: args[0],
      batchSize: parseBatchSize(process.env.WORKFLOW_BATCH_SIZE),
      summaryPath: process.env.GITHUB_STEP_SUMMARY,
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
