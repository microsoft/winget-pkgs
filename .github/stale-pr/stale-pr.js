import { pathToFileURL } from 'node:url';
import { appendFile } from 'node:fs/promises';
import { createClient } from './github-client.js';
import { loadCheckpoint, newCheckpoint, saveCheckpoint } from './checkpoint.js';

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
const ACTIVITY_PAGE_LIMIT = 10;
const CHECK_INTERVAL = 10;
const MANUAL_RECHECK_LIMIT = 10;
const BOT_UPDATE_WINDOW = 90 * 1000;
const SHUTDOWN_MARGIN = 5;
const HUMAN_ACTIVITY = 'Meaningful activity after stale label';
const UNATTRIBUTED_ACTIVITY = 'Unattributed update after stale label';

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
  let labelEvent = null;
  let labelIndex = -1;
  let warning = null;
  for (const [index, event] of events.entries()) {
    if (event.label?.name === STALE && event.event === 'labeled') {
      labelAdded = true;
      labelEvent = event;
      labelIndex = index;
      warning = null;
    } else if (event.label?.name === STALE && event.event === 'unlabeled') {
      labelAdded = false;
      labelEvent = null;
      labelIndex = -1;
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
  return { labelAdded, warning, labelEvent, labelIndex };
}

function validCycleWarning(state) {
  const labelTime = Date.parse(state.labelEvent?.created_at);
  const warningTime = Date.parse(state.warning);
  return Number.isFinite(labelTime) && Number.isFinite(warningTime) && warningTime >= labelTime;
}

function actorKind(actor) {
  if ([POLICY_BOT, ACTIONS_BOT].includes(actor?.id) || actor?.type === 'Bot') return 'bot';
  return actor?.type === 'User' ? 'human' : 'unknown';
}

// GitHub's timeline events have different actor and timestamp fields.
export function activityState(events, reviewComments, issue) {
  const state = markerState(events);
  if (!state.labelAdded) return { ...state, activity: null, uncertain: false };
  const labelTime = Date.parse(state.labelEvent.created_at);
  const updated = Date.parse(issue.updated_at);
  if (!Number.isSafeInteger(state.labelEvent.id) || !Number.isFinite(labelTime) ||
      !Number.isFinite(updated) || updated < labelTime || state.warning && !validCycleWarning(state)) {
    return { ...state, activity: null, uncertain: true };
  }
  let human = false;
  let unknown = false;
  let invalidTime = false;
  const botExplainsUpdate = (time, actor) => actorKind(actor) === 'bot' &&
    time <= updated && updated - time <= BOT_UPDATE_WINDOW;
  let explainedUpdate = updated <= labelTime || botExplainsUpdate(labelTime, state.labelEvent.actor);
  const consider = (time, actor, edited = false) => {
    if (!Number.isFinite(time)) {
      invalidTime = true;
      return;
    }
    if (time < labelTime) return;
    const kind = edited ? 'unknown' : actorKind(actor);
    if (kind === 'human') human = true;
    else if (kind === 'unknown') unknown = true;
    if (kind === 'bot' && botExplainsUpdate(time, actor)) explainedUpdate = true;
  };
  for (const event of events.slice(state.labelIndex + 1)) {
    // These events do not show activity on the PR that needs an author response.
    // Commit dates are not push times and cannot establish post-label activity.
    if ([
      'committed',
      'cross-referenced',
      'deployed',
      'mentioned',
      'referenced',
      'subscribed',
      'unsubscribed',
      'user_blocked',
    ].includes(event.event)) continue;
    const time = Date.parse(event.event === 'reviewed' ? event.submitted_at : event.created_at);
    const actor = event.event === 'reviewed' ? event.user : event.actor ?? event.user;
    consider(time, actor);
  }
  // A comment created before the label can still be edited during the cycle.
  for (const event of events) {
    if (event.event === 'commented' && event.updated_at && event.updated_at !== event.created_at) {
      consider(Date.parse(event.updated_at), null, true);
    }
  }
  for (const comment of reviewComments) {
    consider(Date.parse(comment.created_at), comment.user);
    if (comment.updated_at && comment.updated_at !== comment.created_at) {
      consider(Date.parse(comment.updated_at), null, true);
    }
  }
  return {
    ...state,
    activity: human ? HUMAN_ACTIVITY :
      unknown || !explainedUpdate ? UNATTRIBUTED_ACTIVITY : null,
    unknownEvidence: unknown,
    uncertain: invalidTime && !human,
  };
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

function canWarn(state, allowUnattributedUpdate = false) {
  return state.labelAdded && !state.warning && !state.uncertain &&
    (!state.activity || allowUnattributedUpdate && state.activity === UNATTRIBUTED_ACTIVITY &&
      !state.unknownEvidence);
}

async function readTimeline(client, path) {
  // An incomplete timeline cannot establish that a warning or later activity is absent.
  return client.pages(`${path}/timeline`, { maxPages: TIMELINE_PAGE_LIMIT });
}

async function readActivity(client, path, issue) {
  const events = await readTimeline(client, path);
  const number = path.split('/').at(-1);
  // Review comments need their own endpoint; timeline reviews do not expose each comment.
  const comments = await client.pages(`/pulls/${number}/comments`, { maxPages: ACTIVITY_PAGE_LIMIT });
  return activityState(events, comments, issue);
}

// Post a missing warning only if the inspected state is still current.
// Reconcile an ambiguous response against trusted timeline evidence without blindly posting again.
async function postWarning(client, path, issue, expectedLabelId, allowUnattributedUpdate = false, details = {}) {
  // Recheck the label cycle and issue snapshot immediately before posting or retrying.
  async function check() {
    const state = await readActivity(client, path, issue);
    const current = await client.request(path);
    if (expectedLabelId === undefined) expectedLabelId = state.labelEvent?.id;
    return validStaleIssue(current) && current.updated_at === issue.updated_at &&
      state.labelEvent?.id === expectedLabelId && canWarn(state, allowUnattributedUpdate);
  }
  if (!await check()) return 'skipped';
  await details.beforeWarning?.(expectedLabelId);
  try {
    await client.request(`${path}/comments`, {
      method: 'POST',
      body: { body: warningBody(issue.user?.login) },
      beforeRetry: async () => {
        client.ensureBudget?.(TIMELINE_PAGE_LIMIT + ACTIVITY_PAGE_LIMIT + 2, 'warning retry');
        if (!await check()) throw new Error('PR changed before retrying warning');
      },
    });
  } catch (error) {
    if (error.ambiguousWrite) {
      // A trusted new warning confirms success; its absence is not proof the write failed.
      try {
        const latest = await client.request(path);
        const latestState = markerState(await readTimeline(client, path));
        if (validStaleIssue(latest) && latestState.labelAdded && latestState.labelEvent?.id === expectedLabelId &&
            validCycleWarning(latestState)) return 'warned';
      } catch (recheckError) {
        if (recheckError.rateLimited) {
          recheckError.manualFollowUp = true;
          recheckError.message += `; warning outcome unresolved for ${client.pullUrl(issue.number)}; manual follow-up required`;
          throw recheckError;
        }
        // The outcome remains unknown; do not repeat the comment.
      }
    }
    if (error.writeNotApplied) {
      await details.warningRejected?.();
      error.message += `; warning was not posted for ${client.pullUrl(issue.number)}`;
    } else {
      error.manualFollowUp = true;
      error.message += `; warning outcome unresolved for ${client.pullUrl(issue.number)}; manual follow-up required`;
    }
    throw error;
  }
  return 'warned';
}

// Refresh the issue and the evidence for the current label cycle before closing.
async function closureSnapshot(client, path) {
  const issue = await client.request(path);
  const state = await readActivity(client, path, issue);
  const latest = await client.request(path);
  if (latest.updated_at !== issue.updated_at) return { issue: latest, state: { ...state, uncertain: true } };
  return { issue: latest, state };
}

function canClose(issue, state, warning, labelId, now) {
  return validStaleIssue(issue) && state.labelAdded && !state.activity && !state.uncertain &&
    state.labelEvent?.id === labelId && state.warning === warning && oldEnough(warning, 3, now);
}

// Reserve only the remaining normal path; retries are checked independently.
function normalMutationReserve(action, mode) {
  if (mode === 'observe') return 0;
  if (action === 'mark') return TIMELINE_PAGE_LIMIT + ACTIVITY_PAGE_LIMIT + 4;
  if (action === 'warn' || action === 'remove' || action === 'close' && mode === 'close') {
    return TIMELINE_PAGE_LIMIT + ACTIVITY_PAGE_LIMIT + 3;
  }
  return 0;
}

// Capture the issue and, for labeled PRs, its current warning cycle.
async function inspectPullRequest(client, path, now, details) {
  const checkUnresolvedLabel = issue => {
    if (details.pendingFollowUp) {
      details.labelAbsent = Array.isArray(issue.labels) && !hasLabel(issue, STALE);
      details.pendingLabelResolved = details.labelAbsent;
    }
    if (details.pendingFollowUp && (hasLabel(issue, STALE) || !Array.isArray(issue.labels)) &&
        (issue.state !== 'open' || !issue.pull_request || !hasLabel(issue, FEEDBACK) || hasLabel(issue, BLOCKING))) {
      details.manualFollowUp = true;
    }
  };
  const issue = await client.request(path);
  checkUnresolvedLabel(issue);
  let exclusion = '';
  if (issue.state !== 'open') exclusion = 'PR is not open';
  else if (!issue.pull_request) exclusion = 'No longer a pull request';
  else if (!hasLabel(issue, FEEDBACK)) exclusion = 'Needs-Author-Feedback label missing';
  else if (hasLabel(issue, BLOCKING)) exclusion = 'Blocking-Issue label present';
  if (exclusion) {
    details.reason = exclusion;
    return null;
  }

  if (!hasLabel(issue, STALE)) {
    if (!eligible(issue, 5, now)) {
      if (!Number.isFinite(Date.parse(issue.updated_at))) {
        details.reason = 'Invalid or missing update timestamp';
        return null;
      }
      details.reason = 'Updated less than 5 days ago';
      return { notStale: true };
    }
    const current = await client.request(path);
    checkUnresolvedLabel(current);
    if (current.updated_at !== issue.updated_at || !eligible(current, 5, now) ||
        hasLabel(current, STALE)) {
      details.reason = 'PR changed during inspection';
      return null;
    }
    return { issue: current, state: null };
  }

  const state = await readActivity(client, path, issue);
  const current = await client.request(path);
  checkUnresolvedLabel(current);
  if (current.updated_at !== issue.updated_at || !validStaleIssue(current)) {
    details.reason = 'PR changed during inspection';
    return null;
  }
  return { issue: current, state };
}

// Decide without writing; the mutation helpers independently recheck before writes.
export function decideAction(snapshot, now, pendingLabel = false) {
  if (!snapshot || snapshot.notStale) return 'skipped';
  const { issue, state } = snapshot;
  if (!state) return 'mark';
  if (!state.labelAdded) return 'skipped';
  if (state.uncertain) return 'skipped';
  if (canWarn(state, pendingLabel)) return 'warn';
  if (state.activity === UNATTRIBUTED_ACTIVITY) {
    if (state.warning && !state.unknownEvidence && !oldEnough(state.warning, 3, now)) return 'pending';
    return state.warning ? 'blocked' : 'skipped';
  }
  if (state.activity) return 'remove';
  if (!oldEnough(state.warning, 3, now)) return 'pending';
  return 'close';
}

function determinationReason(action, snapshot, now) {
  if (action === 'warn') return 'No trusted warning in the current stale-label cycle';
  if (action === 'remove') return snapshot.state.activity;
  if (action === 'skipped' && snapshot?.state?.uncertain) return 'Incomplete or invalid activity evidence';
  if (action === 'skipped' && snapshot?.state?.activity === UNATTRIBUTED_ACTIVITY) {
    return 'Unattributed update; deferred for review';
  }
  if (action === 'blocked') return 'Unattributed update; automatic closure blocked';
  if (action === 'skipped' && snapshot?.state && !snapshot.state.labelAdded) {
    return 'Stale-label event not found in timeline';
  }
  if (action === 'pending') {
    const reasons = [];
    if (!Number.isFinite(Date.parse(snapshot.state.warning))) reasons.push('Invalid warning timestamp');
    else if (!oldEnough(snapshot.state.warning, 3, now)) reasons.push('Warning is less than 3 days old');
    if (snapshot.state.activity === UNATTRIBUTED_ACTIVITY) reasons.push('Unattributed update blocks closure');
    return reasons.join('; ');
  }
  return '';
}

async function markPullRequest({ client, path, number, now, mode, log }, current, details) {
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
        client.ensureBudget?.(TIMELINE_PAGE_LIMIT + ACTIVITY_PAGE_LIMIT + 5, 'label retry and warning');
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
    const result = await postWarning(client, path, labeledIssue, undefined, true, details);
    if (result !== 'warned') {
      details.deferRetry = true;
      details.reason = 'Label applied; warning deferred for a later recheck';
      return 'skipped';
    }
  } catch (error) {
    error.message += `; label applied but warning may be missing for ${url}`;
    throw error;
  }
  return 'marked';
}

// Recheck the label cycle before deletion and every retry.
async function removeStaleLabel({ client, path, number, mode, log }, original, details) {
  const url = client.pullUrl(number);
  log(`${mode === 'observe' ? '[Dry Run] ' : ''}Removing stale label - ${url}`);
  if (mode === 'observe') return 'removed';
  client.ensureBudget?.(TIMELINE_PAGE_LIMIT + ACTIVITY_PAGE_LIMIT + 3, 'stale-label removal');
  const matches = snapshot => validStaleIssue(snapshot.issue) && !snapshot.state.uncertain &&
    snapshot.state.activity === HUMAN_ACTIVITY && snapshot.state.labelEvent?.id === original.state.labelEvent?.id &&
    snapshot.issue.updated_at === original.issue.updated_at;
  const check = async () => matches(await closureSnapshot(client, path));
  if (!await check()) {
    details.deferRetry = true;
    details.deferReview = true;
    return 'skipped';
  }
  try {
    await client.request(`${path}/labels/${encodeURIComponent(STALE)}`, {
      method: 'DELETE',
      beforeRetry: async () => {
        client.ensureBudget?.(TIMELINE_PAGE_LIMIT + ACTIVITY_PAGE_LIMIT + 3, 'stale-label removal retry');
        if (!await check()) throw new Error('PR changed before retrying stale-label removal');
      },
    });
  } catch (error) {
    if (error.ambiguousWrite || error.status === 404) {
      try {
        const latest = await client.request(path);
        if (!hasLabel(latest, STALE)) return 'removed';
      } catch (recheckError) {
        if (recheckError.rateLimited || recheckError.quota || recheckError.deadline) {
          recheckError.manualFollowUp = true;
          recheckError.message += `; stale-label removal outcome unresolved for ${url}; manual follow-up required`;
          throw recheckError;
        }
        // The outcome remains unresolved; do not delete a potentially new cycle.
      }
      error.manualFollowUp = true;
      error.message += `; stale-label removal outcome unresolved for ${url}; manual follow-up required`;
    }
    throw error;
  }
  return 'removed';
}

async function warnPullRequest({ client, path, number, mode, log }, { issue, state }, details) {
  warningBody(issue.user?.login);
  log(`${mode === 'observe' ? '[Dry Run] ' : ''}Warning stale PR - ${client.pullUrl(number)}`);
  return mode === 'observe' ? 'warned' :
    postWarning(client, path, issue, state.labelEvent.id, details.pendingLabel, details);
}

async function closePullRequest({ client, path, number, now, mode, log }, { issue: current, state }) {
  const { warning } = state;
  const url = client.pullUrl(number);
  log(`${mode !== 'close' ? '[Dry Run] ' : ''}Closing stale PR - ${url}`);
  if (mode !== 'close') return 'closed';
  const snapshot = await closureSnapshot(client, path);
  if (snapshot.issue.updated_at !== current.updated_at ||
      !canClose(snapshot.issue, snapshot.state, warning, state.labelEvent.id, now)) return 'skipped';
  try {
    await client.request(`/pulls/${number}`, {
      method: 'PATCH',
      body: { state: 'closed' },
      beforeRetry: async () => {
        client.ensureBudget?.(TIMELINE_PAGE_LIMIT + ACTIVITY_PAGE_LIMIT + 3, 'closure retry');
        const latest = await closureSnapshot(client, path);
        if (!canClose(latest.issue, latest.state, warning, state.labelEvent.id, now) ||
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
  const snapshot = await inspectPullRequest(client, path, now, details);
  // Keep the existing skipped outcome while reporting confirmed recent activity separately.
  if (snapshot?.notStale) details.notStale = true;
  if (details.pendingWarning) {
    if (!snapshot?.state?.labelAdded || snapshot.state.labelEvent?.id !== details.pendingWarning ||
        snapshot.state.uncertain || !validCycleWarning(snapshot.state)) {
      details.manualFollowUp = true;
      details.reason = 'Previous warning outcome unresolved';
      return 'skipped';
    }
    details.pendingWarningResolved = true;
  }
  if (details.pendingLabel && snapshot?.state?.labelAdded && !snapshot.state.uncertain &&
      validCycleWarning(snapshot.state)) {
    details.pendingLabelResolved = true;
  }
  const action = decideAction(snapshot, now, details.pendingLabel);
  details.reason ||= determinationReason(action, snapshot, now);
  if (['skipped', 'blocked'].includes(action) && snapshot?.state?.activity === UNATTRIBUTED_ACTIVITY &&
      snapshot.state.unknownEvidence) {
    details.deferRetry = true;
    details.deferReview = true;
  }
  const actionable = action === 'mark' || action === 'warn' || action === 'close' && mode !== 'mark';
  const reserve = normalMutationReserve(action, mode);
  if (reserve && client.ensureBudget) {
    log(`Core API quota before ${action}: ${client.remaining?.() ?? 'unknown'} remaining; normal path: ${reserve} requests plus shutdown margin`);
    const purpose = action === 'mark' ? 'mark and warning' : action === 'warn' ? 'warning' :
      action === 'remove' ? 'stale-label removal' : 'closure';
    client.ensureBudget(reserve, purpose);
  }
  if (actionable) await details.beforeAction?.(action);
  if (action === 'remove' && mode !== 'observe') await details.beforeRemoval?.();
  let result;
  switch (action) {
    case 'mark': result = await markPullRequest(context, snapshot.issue, details); break;
    case 'warn': result = await warnPullRequest(context, snapshot, details); break;
    case 'close': result = await closePullRequest(context, snapshot); break;
    case 'remove': result = await removeStaleLabel(context, snapshot, details); break;
    case 'pending': result = 'pending'; break;
    case 'blocked': result = 'blocked'; break;
    default: result = 'skipped';
  }
  if (result === 'skipped' && action === 'warn') {
    details.reason = 'PR changed or warning already exists';
    details.deferRetry = true;
    details.deferReview = true;
  }
  if (result === 'skipped' && action === 'close') {
    details.reason = 'PR changed or is no longer eligible for closure';
    details.deferRetry = true;
    details.deferReview = true;
  }
  if (result === 'skipped' && action === 'remove') details.reason = 'PR or stale-label cycle changed before removal';
  if (result === 'removed' && !details.reason) details.reason = 'Activity detected during warning recheck';
  return result;
}

// An unset batch size means all candidates; reject zero, fractions, and unsafe integers.
export function parseBatchSize(value) {
  if (value === undefined) return Infinity;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('WORKFLOW_BATCH_SIZE must be a positive integer');
  }
  return Number(value);
}

function escapeTableCell(value) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  const short = text.length > 240 ? `${text.slice(0, 237)}...` : text;
  return short
    .replace(/[\\`*_{}\[\]()!#]/g, '\\$&')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '&#124;');
}

function formatDeterminations(rows) {
  if (!rows.length) return '';
  const table = rows.map(({ number, url, determination, reason }) =>
    `| [#${number}](${url}) | ${escapeTableCell(determination)} | ${escapeTableCell(reason)} |`).join('\n');
  return `<details>\n<summary>Pull request determinations</summary>\n\n` +
    `| PR Number | Determination | Summary |\n| --- | --- | --- |\n${table}\n\n</details>\n\n`;
}

function formatSummary(mode, counts, { notStale, prErrors, searchComplete, determinations }) {
  const marked = mode === 'observe' ? 'Would mark' : 'Did mark';
  const warned = mode === 'observe' ? 'Would warn' : 'Did warn';
  const closed = mode === 'close' ? 'Did close' : 'Would close';
  const removed = mode === 'observe' ? 'Would remove stale label' : 'Did remove stale label';
  const alreadyMarked = counts.warned + counts.pending + counts.blocked + counts.closed + counts.removed;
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
    ['Already marked', 'Closure blocked', counts.blocked],
    ['Already marked', closed, counts.closed],
    ['Already marked', removed, counts.removed],
  ].filter(([, , count]) => count > 0);
  const colors = {
    Candidates: '#2563eb', 'Not stale': '#4b5563', Stale: '#7c3aed', Skipped: '#6b7280',
    Errors: '#dc2626', Unprocessed: '#9ca3af', [marked]: '#86efac',
    'Already marked': '#c4b5fd', [warned]: '#67e8f9', Pending: '#facc15', [closed]: '#fb923c',
    [removed]: '#a7f3d0', 'Closure blocked': '#f87171',
  };
  const candidateCount = searchComplete ? `${counts.candidates} inspected` : 'unknown (search incomplete)';
  let summary = `## Stale pull request summary\n\nMode: ${mode}\n\nCandidates: ${candidateCount}\n\n`;
  if (edges.length) {
    const config = Object.entries(colors).map(([name, color]) => `      ${name}: "${color}"`).join('\n');
    summary += `\`\`\`mermaid\n---\nconfig:\n  sankey:\n    showValues: true\n    linkColor: target\n` +
      `    nodeColors:\n${config}\n---\nsankey-beta\n${edges.map(edge => edge.join(',')).join('\n')}\n\`\`\`\n\n`;
  }
  summary += formatDeterminations(determinations);
  if (counts.errors > prErrors) summary += `Run-level errors: ${counts.errors - prErrors}\n\n`;
  if (counts.unprocessed) summary += 'Processing stopped before all candidates were processed.\n\n';
  return summary;
}

async function* candidatePages(client) {
  const path = `/issues?state=open&labels=${encodeURIComponent(FEEDBACK)}&sort=updated&direction=asc`;
  if (client.pageIterator) yield* client.pageIterator(path);
  else yield await client.pages(path);
}

function advanceCursor(state, issue) {
  // GitHub does not specify a stable secondary ordering for equal timestamps.
  if (state.cursor && Date.parse(state.cursor.updatedAt) === Date.parse(issue.updated_at)) {
    if (!state.cursor.numbers.includes(issue.number)) state.cursor.numbers.push(issue.number);
  } else {
    state.cursor = { updatedAt: issue.updated_at, numbers: [issue.number] };
  }
}

function passedCursor(issue, cursor) {
  if (!cursor) return true;
  const updated = Date.parse(issue.updated_at);
  const saved = Date.parse(cursor.updatedAt);
  return !Number.isFinite(updated) || updated > saved ||
    updated === saved && !cursor.numbers.includes(issue.number);
}

// Recent unlabeled PRs cannot be marked; stale-labeled PRs still need warning repair.
function isRecentUnlabeled(issue, now) {
  return Array.isArray(issue.labels) &&
    issue.state === 'open' && issue.pull_request && hasLabel(issue, FEEDBACK) &&
    !hasLabel(issue, BLOCKING) && !hasLabel(issue, STALE) &&
    Number.isFinite(Date.parse(issue.updated_at)) && !oldEnough(issue.updated_at, 5, now);
}

function countRemainingCandidates(items, start, seen) {
  return items.slice(start).filter(item => item?.pull_request && !seen.has(item.number)).length;
}

function determinationLabel(result, mode) {
  if (result === 'marked') return mode === 'observe' ? 'Would mark' : 'Marked';
  if (result === 'closed') return mode === 'close' ? 'Closed' : 'Would close';
  if (result === 'warned') return mode === 'observe' ? 'Would warn' : 'Warned';
  if (result === 'removed') return mode === 'observe' ? 'Would remove stale label' : 'Removed stale label';
  if (result === 'blocked') return 'Closure blocked';
  return result === 'pending' ? 'Pending' : 'Skipped';
}

// Inspect until the action cap or a safe resource boundary, resuming on the next run.
export async function run(client, now = Date.now(), {
  mode = 'observe', batchSize = Infinity, summaryPath, log = console.log,
  checkpoint = newCheckpoint('local', mode), checkpointPath, source = null,
} = {}) {
  if (!['observe', 'mark', 'close'].includes(mode)) throw new Error('Invalid mode');
  if (batchSize !== Infinity && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
    throw new Error('Invalid batch size');
  }
  const counts = { candidates: 0, skipped: 0, pending: 0, blocked: 0, marked: 0, warned: 0, closed: 0, removed: 0, errors: 0, unprocessed: 0 };
  const summaryCounts = { notStale: 0, prErrors: 0, searchComplete: false, determinations: [] };
  const seen = new Set();
  const recorded = new Set();
  // Only retry entries present at startup; a failed PR must not loop within one run.
  const retryNumbers = checkpoint.retry.filter(item => !item.manual).map(item => item.number);
  // Compare against the starting cursor even as progress advances the saved cursor.
  const resumeCursor = checkpoint.cursor ? structuredClone(checkpoint.cursor) : null;
  let actionCount = 0;
  let inspections = 0;
  let lastTime = -Infinity;
  let canAdvance = true;
  let stopReason = '';
  let complete = false;
  checkpoint.source = source;
  const persist = () => saveCheckpoint(checkpointPath, checkpoint);
  const removeRetry = number => { checkpoint.retry = checkpoint.retry.filter(item => item.number !== number); };
  const rememberRetry = (number, manual = false) => {
    const existing = checkpoint.retry.find(item => item.number === number);
    if (existing) existing.manual ||= manual;
    else checkpoint.retry.push({ number, manual });
    if (manual && !checkpoint.manual.includes(number)) checkpoint.manual.push(number);
  };
  const resolveFollowUp = (number, entry, details, result) => {
    if (details.pendingWarningResolved && entry) delete entry.pendingWarning;
    if (details.pendingLabelResolved && entry) delete entry.pendingLabel;
    if (details.manualFollowUp) {
      rememberRetry(number, true);
      details.reason += details.pendingWarning ? '; manual follow-up required' : '; stale label needs manual follow-up';
    } else if (details.pendingLabel && ['skipped', 'pending'].includes(result) && !details.pendingLabelResolved) {
      details.deferRetry = true;
      details.reason += '; pending stale-label recheck queued';
    }
    if (mode === 'observe' && !details.labelAbsent &&
        (details.pendingReview || details.pendingLabel && !details.pendingLabelResolved) &&
        ['marked', 'warned', 'removed', 'closed'].includes(result)) {
      details.deferRetry = true;
      details.reason += '; pending action retained in observation mode';
    }
    if (details.deferRetry) {
      rememberRetry(number);
      if (details.deferReview) checkpoint.retry.find(item => item.number === number).pendingReview = true;
    } else if (!details.manualFollowUp) removeRetry(number);
  };
  const recordDetermination = (number, determination, reason = '') => {
    if (recorded.has(number)) return;
    recorded.add(number);
    summaryCounts.determinations.push({ number, url: client.pullUrl(number), determination, reason });
  };
  const disableCursorAdvancement = message => {
    if (canAdvance) log(message);
    canAdvance = false;
    checkpoint.cursor = null;
  };
  const recordUnprocessed = (items, start) => {
    for (const item of items.slice(start)) {
      if (item?.pull_request && Number.isSafeInteger(item.number) && item.number > 0 && !seen.has(item.number)) {
        recordDetermination(item.number, 'Unprocessed', 'Action limit reached');
      }
    }
  };
  const recheckManual = async () => {
    const numbers = checkpoint.manual.slice(0, MANUAL_RECHECK_LIMIT);
    for (const number of numbers) {
      const entry = checkpoint.retry.find(item => item.number === number && item.manual);
      if (entry && (entry.pendingLabel || entry.pendingReview || entry.pendingWarning)) {
        try {
          client.ensureBudget?.(1, 'manual follow-up recheck');
          const current = await client.request(`/issues/${number}`);
          if (Array.isArray(current.labels) && !hasLabel(current, STALE) && !entry.pendingWarning) {
            removeRetry(number);
            checkpoint.manual = checkpoint.manual.filter(item => item !== number);
            log(`#${number}: manual follow-up cleared; stale label absent`);
            continue;
          }
          if (entry.pendingWarning && validStaleIssue(current)) {
            client.ensureBudget?.(TIMELINE_PAGE_LIMIT + 1, 'manual warning reconciliation');
            const state = markerState(await readTimeline(client, `/issues/${number}`));
            const latest = await client.request(`/issues/${number}`);
            if (validStaleIssue(latest) && latest.updated_at === current.updated_at &&
                state.labelAdded && state.labelEvent?.id === entry.pendingWarning && validCycleWarning(state)) {
              delete entry.pendingWarning;
              delete entry.pendingLabel;
              entry.manual = false;
              checkpoint.manual = checkpoint.manual.filter(item => item !== number);
              if (!entry.pendingReview) removeRetry(number);
              log(`#${number}: manual warning follow-up cleared; trusted warning confirmed`);
              continue;
            }
          }
        } catch (error) {
          if (error.quota) {
            log('Insufficient quota for further manual follow-up checks.');
            break;
          }
          if (error.rateLimited || error.status === 401 || error.status === 403 ||
              error.status === 429 || error.deadline) throw error;
          log(`#${number}: manual follow-up recheck failed: ${error.message}`);
        }
      }
      checkpoint.manual = checkpoint.manual.filter(item => item !== number);
      checkpoint.manual.push(number);
    }
  };
  const inspect = async (issue, retry = false) => {
    const number = issue.number;
    if (seen.has(number)) return;
    if (++inspections % CHECK_INTERVAL === 0) {
      const remaining = await client.rateLimit();
      log(`Core API requests remaining: ${remaining}; actionable attempts: ${actionCount}`);
    }
    seen.add(number);
    counts.candidates++;
    let started = false;
    try {
      let result;
      const retryEntry = checkpoint.retry.find(item => item.number === number);
      const details = {
        pendingLabel: retryEntry?.pendingLabel === true,
        pendingReview: retryEntry?.pendingReview === true,
        pendingWarning: retryEntry?.pendingWarning,
        pendingFollowUp: !!(retryEntry?.pendingLabel || retryEntry?.pendingReview || retryEntry?.pendingWarning),
        beforeWarning: async labelId => {
          rememberRetry(number);
          checkpoint.retry.find(item => item.number === number).pendingWarning = labelId;
          await persist();
        },
        warningRejected: async () => {
          delete checkpoint.retry.find(item => item.number === number).pendingWarning;
          await persist();
        },
        beforeAction: async action => {
          if (actionCount >= batchSize) {
            const error = new Error('Action limit reached');
            error.actionLimit = true;
            throw error;
          }
          actionCount++;
          started = true;
          checkpoint.turn = retry ? 'fresh' : 'retry';
          // Record the in-flight PR before the first write; later runs re-inspect it.
          rememberRetry(number);
          if (action === 'mark' && mode !== 'observe') {
            checkpoint.retry.find(item => item.number === number).pendingLabel = true;
          }
          await persist();
        },
        beforeRemoval: async () => {
          started = true;
          rememberRetry(number);
          await persist();
        },
      };
      if (!retry && !details.pendingFollowUp && isRecentUnlabeled(issue, now)) {
        result = 'skipped';
        details.notStale = true;
        details.reason = 'Updated less than 5 days ago';
      } else {
        result = await processPullRequest(client, number, now, mode, log, details);
      }
      resolveFollowUp(number, retryEntry, details, result);
      counts[result]++;
      if (result === 'skipped' && details.notStale) summaryCounts.notStale++;
      recordDetermination(number, determinationLabel(result, mode),
        result === 'marked' || result === 'closed' ? '' : details.reason);
      log(`#${number}: ${result}${retry ? ' (retry)' : ''}`);
    } catch (error) {
      if (error.actionLimit || (error.quota || error.deadline) && !started) {
        seen.delete(number);
        counts.candidates--;
        recordDetermination(number, 'Unprocessed', error.message);
        throw error;
      }
      counts.errors++;
      summaryCounts.prErrors++;
      recordDetermination(number, 'Failed', error.message || 'Unknown error');
      rememberRetry(number, error.manualFollowUp === true);
      console.error(`#${number}: ${error.message}`);
      if (error.rateLimited || error.status === 401 || error.status === 403 ||
          error.status === 429 || error.quota || error.deadline) throw error;
    }
  };
  const nextRetry = async () => {
    while (retryNumbers.length) {
      const number = retryNumbers.shift();
      if (seen.has(number) || checkpoint.manual.includes(number) ||
          !checkpoint.retry.some(item => item.number === number && !item.manual)) continue;
      await inspect({ number }, true);
      await persist();
      return true;
    }
    return false;
  };
  try {
    await persist();
    client.setBudgetMargin?.(SHUTDOWN_MARGIN);
    const initial = await client.rateLimit();
    log(`Core API requests remaining before search: ${initial}`);
    if (checkpoint.manual.length) log(`Manual follow-up required for: ${checkpoint.manual.map(number => `#${number}`).join(', ')}`);
    if (initial < 1 + SHUTDOWN_MARGIN) throw new Error('Insufficient core API quota for candidate search');
    let firstPage = true;
    outer: for await (const items of candidatePages(client)) {
      if (firstPage) {
        log(`Core API requests remaining after first page: ${await client.rateLimit()}`);
        firstPage = false;
      }
      for (let index = 0; index < items.length; index++) {
        const issue = items[index];
        if (!issue || typeof issue !== 'object') {
          disableCursorAdvancement('Invalid candidate metadata; resetting cursor so the next run restarts from the beginning.');
          continue;
        }
        const time = Date.parse(issue.updated_at);
        if (!Number.isFinite(time) || time < lastTime) {
          // A cursor is unsafe after an ordering anomaly, including if this run is interrupted.
          disableCursorAdvancement('Candidate ordering or timestamp anomaly; resetting cursor so the next run restarts from the beginning.');
        }
        if (Number.isFinite(time)) lastTime = time;
        if (!issue.pull_request) continue;
        if (!Number.isSafeInteger(issue.number) || issue.number < 1) {
          disableCursorAdvancement('Invalid pull request number; resetting cursor so the next run restarts from the beginning.');
          continue;
        }
        if (!passedCursor(issue, resumeCursor)) continue;
        // Persisting this turn keeps a one-action batch fair across successive runs.
        if (checkpoint.turn === 'retry') await nextRetry();
        if (actionCount >= batchSize) {
          counts.unprocessed += countRemainingCandidates(items, index, seen);
          recordUnprocessed(items, index);
          stopReason = 'action limit reached';
          break outer;
        }
        if (checkpoint.manual.includes(issue.number)) {
          if (!seen.has(issue.number)) {
            seen.add(issue.number);
            counts.candidates++;
            counts.skipped++;
            recordDetermination(issue.number, 'Skipped', 'Manual follow-up required for an unresolved action');
          }
        } else await inspect(issue);
        if (canAdvance) advanceCursor(checkpoint, issue);
        await persist();
        if (actionCount >= batchSize) {
          counts.unprocessed += countRemainingCandidates(items, index + 1, seen);
          recordUnprocessed(items, index + 1);
          stopReason = 'action limit reached';
          break outer;
        }
      }
    }
    if (!stopReason) {
      complete = canAdvance;
      summaryCounts.searchComplete = true;
      // Reaching the end starts the next pass at the oldest result again.
      checkpoint.cursor = null;
      while (actionCount < batchSize && await nextRetry()) {}
    }
    await recheckManual();
    await persist();
    if (counts.errors) throw new Error(`${counts.errors} pull request(s) failed`);
  } catch (error) {
    if (!counts.errors) counts.errors++;
    stopReason = error.message;
    throw error;
  } finally {
    let checkpointError;
    try {
      await persist();
    } catch (error) {
      checkpointError = error;
      counts.errors++;
      log(`Checkpoint save failed: ${error.message}`);
    }
    const summary = formatSummary(mode, counts, summaryCounts);
    const details = `Inspected: ${counts.candidates}; actionable attempts: ${actionCount}; ` +
      `queued retries: ${checkpoint.retry.filter(item => !item.manual).length}; ` +
      `manual follow-up: ${checkpoint.manual.length}.\n\n` +
      `Pass: ${complete ? 'complete' : 'incomplete; more results may remain'}${stopReason ? ` (${stopReason})` : ''}.\n\n`;
    log(summary + details);
    if (summaryPath) await appendFile(summaryPath, summary + details);
    if (checkpointError) throw checkpointError;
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
    const source = process.env.GITHUB_RUN_ID ? {
      runId: Number(process.env.GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
      sha: process.env.GITHUB_SHA,
    } : null;
    const priorSource = process.env.CHECKPOINT_RUN_ID ? {
      runId: Number(process.env.CHECKPOINT_RUN_ID), attempt: Number(process.env.CHECKPOINT_RUN_ATTEMPT),
      sha: process.env.CHECKPOINT_SHA,
    } : null;
    const checkpoint = await loadCheckpoint(process.env.CHECKPOINT_PATH, process.env.GH_REPOSITORY, args[0], priorSource);
    await run(createClient(process.env.GH_TOKEN, process.env.GH_REPOSITORY, fetch, { deadline }), Date.now(), {
      mode: args[0],
      batchSize: parseBatchSize(process.env.WORKFLOW_BATCH_SIZE),
      summaryPath: process.env.GITHUB_STEP_SUMMARY,
      checkpoint, checkpointPath: process.env.CHECKPOINT_PATH, source,
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
