import { pathToFileURL } from 'node:url';
import { appendFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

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
const MAX_RETRIES = 3;
// Budget for timeline reads, state checks, writes, and retry attempts before processing a PR.
const REQUESTS_PER_PR = (12 + (3 + MAX_RETRIES) * TIMELINE_PAGE_LIMIT + 3) * (MAX_RETRIES + 1);
const OBSERVE_REQUESTS_PER_PR = (2 + TIMELINE_PAGE_LIMIT) * (MAX_RETRIES + 1);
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

// Return the delay for a primary or secondary throttle, or null for a non-throttle.
// A 403 can be a permissions error, so retry only when GitHub indicates throttling.
function retryDelay(response, message, attempt, now) {
  if (response.status !== 403 && response.status !== 429) return null;
  const headers = response.headers;
  const remaining = headers?.get('x-ratelimit-remaining');
  const retryAfter = headers?.get('retry-after');
  const primary = remaining === '0';
  const secondary = response.status === 429 || retryAfter !== null && retryAfter !== undefined ||
    /secondary rate limit|abuse detection/i.test(message);
  if (!primary && !secondary) return null;
  let delay = 0;
  if (primary) {
    // Primary exhaustion cannot be retried before the reset, even with Retry-After.
    const reset = Number(headers?.get('x-ratelimit-reset'));
    if (!Number.isFinite(reset) || reset <= 0) return { delay: null, primary };
    delay = Math.max(0, reset * 1000 - now) + 1000;
  }
  if (retryAfter != null) {
    const seconds = Number(retryAfter);
    const date = Date.parse(retryAfter);
    const requested = retryAfter.trim() && Number.isFinite(seconds) && seconds >= 0
      ? seconds * 1000 : Number.isFinite(date) ? Math.max(0, date - now) : null;
    if (requested !== null) delay = Math.max(delay, requested);
    else if (!primary) delay = Math.max(delay, 60000 * 2 ** attempt);
  } else if (!primary) {
    // GitHub recommends at least a minute when secondary throttling has no retry header.
    delay = Math.max(delay, 60000 * 2 ** attempt);
  }
  if (secondary && attempt > 0) delay = Math.max(delay, 60000 * 2 ** attempt);
  return { delay, primary };
}

// Encapsulate authenticated GitHub requests, bounded retries, pagination, and quota.
// Injected clock, wait, fetch, and logging functions make retry behavior testable.
export function createClient(token, repository, fetchImpl = fetch, {
  now = Date.now, wait = sleep, deadline = Infinity, log = console.log,
} = {}) {
  if (!token || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository ?? '')) {
    throw new Error('Missing token or invalid repository');
  }
  const api = 'https://api.github.com';
  const base = `${api}/repos/${repository}`;
  let lastWrite = 0;
  // Response headers can disagree with /rate_limit; retain the lowest observed budget.
  let observedRemaining = Infinity;
  // Repository paths are the default; root paths are used for endpoints such as /rate_limit.
  // Only definite throttle responses are retried; ambiguous writes are returned to the caller.
  async function request(path, method = 'GET', body, root = false, beforeRetry = async () => {}) {
    for (let attempt = 0; ; attempt++) {
      if (now() >= deadline) throw new Error('Workflow deadline reached');
      if (method !== 'GET') {
        await wait(Math.max(0, lastWrite + 1000 - now()));
        if (now() >= deadline) throw new Error('Workflow deadline reached');
        lastWrite = now();
      }
      if (!root) observedRemaining = Math.max(0, observedRemaining - 1);
      let response;
      try {
        response = await fetchImpl(`${root ? api : base}${path}`, {
          method,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'user-agent': 'winget-stale-pr-policy',
            'x-github-api-version': '2022-11-28',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        // A lost response does not establish whether GitHub applied the write.
        if (method !== 'GET') error.ambiguousWrite = true;
        throw error;
      }
      const header = response.headers?.get('x-ratelimit-remaining');
      if (!root && header !== null && header !== undefined && /^\d+$/.test(header)) {
        observedRemaining = Math.min(observedRemaining, Number(header));
      }
      if (response.ok) {
        if (response.status === 204) return null;
        try {
          return await response.json();
        } catch (error) {
          if (method !== 'GET') error.ambiguousWrite = true;
          throw error;
        }
      }
      const details = await response.json().catch(() => ({}));
      const retry = retryDelay(response, details.message ?? '', attempt, now());
      const error = new Error(`GitHub API ${method} ${path.split('?')[0]} failed: ${response.status}`);
      error.status = response.status;
      error.rateLimited = retry !== null;
      error.ambiguousWrite = method !== 'GET' && response.status >= 500;
      if (!retry || retry.delay === null || attempt >= MAX_RETRIES) throw error;
      const retryAt = now() + retry.delay;
      if (retryAt >= deadline) {
        error.message += `; retry after ${new Date(retryAt).toISOString()} exceeds workflow deadline`;
        throw error;
      }
      log(`Rate limited; retrying ${method} ${path.split('?')[0]} after ${new Date(retryAt).toISOString()}`);
      await wait(retry.delay);
      if (retry.primary) observedRemaining = Infinity;
      // State may have changed during the backoff, even when the rejected write was safe to retry.
      if (method !== 'GET') await beforeRetry();
    }
  }
  // Collect complete pages until exhausted or the caller's stopping condition is met.
  // Hitting the page limit fails rather than returning potentially incomplete evidence.
  async function pages(path, { stop = () => false, maxPages = 1000, perPage = 100, beforePage = async () => {} } = {}) {
    const results = [];
    for (let page = 1; page <= maxPages; page++) {
      await beforePage(page);
      const separator = path.includes('?') ? '&' : '?';
      const items = await request(`${path}${separator}per_page=${perPage}&page=${page}`);
      if (!Array.isArray(items)) throw new Error('Expected paginated array');
      results.push(...items);
      if (items.length < perPage || stop(results)) return results;
    }
    throw new Error('Pagination limit exceeded');
  }
  // Combine the reported core quota with the lowest observed response-header budget.
  async function rateLimit() {
    const result = await request('/rate_limit', 'GET', undefined, true);
    const remaining = result.resources?.core?.remaining;
    if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error('Invalid core rate limit');
    observedRemaining = Math.min(observedRemaining, remaining);
    return observedRemaining;
  }
  return { request, pages, rateLimit, pullUrl: number => `https://github.com/${repository}/pull/${number}` };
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
// Reconcile an ambiguous response against trusted timeline evidence without blindly reposting.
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
    await client.request(`${path}/comments`, 'POST', { body: warningBody(issue.user?.login) }, false, async () => {
      if (!await check()) throw new Error('PR changed before retrying warning');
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

// Classify one PR and return skipped, pending, marked, warned, or closed.
// Observe never writes; mark can label and warn; close also permits closure.
export async function processPullRequest(client, number, now = Date.now(), mode = 'observe', log = console.log) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number');
  if (!['observe', 'mark', 'close'].includes(mode)) throw new Error('Invalid mode');
  const path = `/issues/${number}`;
  const url = client.pullUrl(number);
  const issue = await client.request(path);
  if (issue.state !== 'open' || !issue.pull_request || !hasLabel(issue, FEEDBACK) ||
      hasLabel(issue, BLOCKING)) return 'skipped';

  if (!hasLabel(issue, STALE)) {
    if (!eligible(issue, 5, now)) return 'skipped';
    const current = await client.request(path);
    if (current.updated_at !== issue.updated_at || !eligible(current, 5, now) ||
        hasLabel(current, STALE)) return 'skipped';
    warningBody(current.user?.login);
    log(`${mode === 'observe' ? '[Dry Run] ' : ''}Marking stale PR - ${url}`);
    if (mode !== 'observe') {
      // Apply the label first so a later run can identify an incomplete warning.
      try {
        await client.request(`${path}/labels`, 'POST', { labels: [STALE] }, false, async () => {
          const latest = await client.request(path);
          if (latest.updated_at !== current.updated_at || !eligible(latest, 5, now) || hasLabel(latest, STALE)) {
            throw new Error('PR changed before retrying stale label');
          }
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
    }
    return 'marked';
  }

  // Already-labeled PRs need timeline evidence to repair warnings or consider closure.
  const events = await readTimeline(client, path);
  const { labelAdded, warning } = markerState(events);
  const current = await client.request(path);
  if (current.updated_at !== issue.updated_at || current.state !== 'open' || !current.pull_request ||
      !hasLabel(current, FEEDBACK) || hasLabel(current, BLOCKING) || !hasLabel(current, STALE)) return 'skipped';

  if (!labelAdded) return 'skipped';
  if (!warning) {
    warningBody(current.user?.login);
    log(`${mode === 'observe' ? '[Dry Run] ' : ''}Warning stale PR - ${url}`);
    if (mode !== 'observe') return postWarning(client, path, current);
    return 'warned';
  }
  if (!oldEnough(warning, 3, now) || !eligible(current, 3, now)) return 'pending';
  log(`${mode !== 'close' ? '[Dry Run] ' : ''}Closing stale PR - ${url}`);
  if (mode === 'close') {
    const snapshot = await closureSnapshot(client, path);
    if (snapshot.issue.updated_at !== current.updated_at ||
        !canClose(snapshot.issue, snapshot.state, warning, now)) return 'skipped';
    try {
      await client.request(`/pulls/${number}`, 'PATCH', { state: 'closed' }, false, async () => {
        const latest = await closureSnapshot(client, path);
        if (!canClose(latest.issue, latest.state, warning, now) ||
            latest.issue.updated_at !== snapshot.issue.updated_at) throw new Error('PR changed before retrying closure');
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
  }
  return 'closed';
}

// An unset batch size means all candidates; reject zero, fractions, and unsafe integers.
export function parseBatchSize(value) {
  if (value === undefined) return Infinity;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('WORKFLOW_BATCH_SIZE must be a positive integer');
  }
  return Number(value);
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
        const result = await processPullRequest(client, issue.number, now, mode, log);
        counts[result]++;
        log(`#${issue.number}: ${result}`);
      } catch (error) {
        counts.errors++;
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
    // Publish counts even when processing fails or stops because of throttling.
    const summary = `## Stale pull request summary\n\nMode: ${mode}\n\n` +
      Object.entries(counts).map(([name, count]) => `- ${name}: ${count}`).join('\n') + '\n';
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
