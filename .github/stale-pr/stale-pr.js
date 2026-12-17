import { pathToFileURL } from 'node:url';
import { appendFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const DAY = 24 * 60 * 60 * 1000;
const FEEDBACK = 'Needs-Author-Feedback';
const STALE = 'No-Recent-Activity';
const BLOCKING = 'Blocking-Issue';
const MARKER = '<!-- winget-stale-pr-warning -->';
const WARNING = 'This pull request has been automatically marked as stale because it has been marked as requiring author feedback but has not had any recent activity. It will be closed if no further activity occurs **within 3 days of this comment**.';
const POLICY_BOT = 77245923;
const ACTIONS_BOT = 41898282;
const TIMELINE_PAGE_LIMIT = 10;
const REQUESTS_PER_PR = 2 + TIMELINE_PAGE_LIMIT + 2;
const CHECK_INTERVAL = 10;

function oldEnough(timestamp, days, now) {
  const time = Date.parse(timestamp);
  return Number.isFinite(time) && time <= now - days * DAY;
}

function hasLabel(issue, name) {
  return issue.labels?.some(label => label.name === name) === true;
}

export function eligible(issue, days, now) {
  return issue.state === 'open' && !!issue.pull_request &&
    hasLabel(issue, FEEDBACK) && !hasLabel(issue, BLOCKING) &&
    oldEnough(issue.updated_at, days, now);
}

export function warningState(events) {
  let labelAdded = false;
  let warning = null;
  let activityAfterWarning = false;
  for (const event of events) {
    if (event.label?.name === STALE && event.event === 'labeled') {
      labelAdded = true;
      warning = null;
      activityAfterWarning = false;
    } else if (event.label?.name === STALE && event.event === 'unlabeled') {
      labelAdded = false;
      warning = null;
      activityAfterWarning = false;
    } else if (labelAdded && event.event === 'commented') {
      const body = event.body ?? '';
      const trustedAction = event.actor?.id === ACTIONS_BOT && body.includes(MARKER);
      const trustedPolicy = event.actor?.id === POLICY_BOT &&
        body.includes('###### Template: msftbot/noRecentActivity');
      if ((trustedAction || trustedPolicy) && body.includes(WARNING)) {
        warning = event.created_at;
        activityAfterWarning = false;
      } else if (warning) {
        activityAfterWarning = true;
      }
    } else if (warning) {
      activityAfterWarning = true;
    }
  }
  return { labelAdded, warning, activityAfterWarning };
}

export function warningBody(login) {
  if (!/^[a-z0-9][a-z0-9-]{0,38}(?:\[bot\])?$/i.test(login ?? '')) {
    throw new Error('Invalid pull request author login');
  }
  return `Hello @${login},\n\n${WARNING}\n\n${MARKER}\n\n###### Template: msftbot/noRecentActivity`;
}

export function createClient(token, repository, fetchImpl = fetch) {
  if (!token || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository ?? '')) {
    throw new Error('Missing token or invalid repository');
  }
  const api = 'https://api.github.com';
  const base = `${api}/repos/${repository}`;
  let lastWrite = 0;
  let observedRemaining = Infinity;
  async function request(path, method = 'GET', body, root = false) {
    if (method !== 'GET') {
      await sleep(Math.max(0, lastWrite + 1000 - Date.now()));
      lastWrite = Date.now();
    }
    if (!root) observedRemaining = Math.max(0, observedRemaining - 1);
    const response = await fetchImpl(`${root ? api : base}${path}`, {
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
    const header = response.headers?.get('x-ratelimit-remaining');
    if (!root && header !== null && header !== undefined && /^\d+$/.test(header)) {
      observedRemaining = Math.min(observedRemaining, Number(header));
    }
    if (!response.ok) {
      const error = new Error(`GitHub API ${method} ${path.split('?')[0]} failed: ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }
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
  async function rateLimit() {
    const result = await request('/rate_limit', 'GET', undefined, true);
    const remaining = result.resources?.core?.remaining;
    if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error('Invalid core rate limit');
    observedRemaining = Math.min(observedRemaining, remaining);
    return observedRemaining;
  }
  return { request, pages, rateLimit, pullUrl: number => `https://github.com/${repository}/pull/${number}` };
}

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
    const body = warningBody(current.user?.login);
    log(`${mode === 'observe' ? '[Dry Run] ' : ''}Marking stale PR - ${url}`);
    if (mode !== 'observe') {
      await client.request(`${path}/labels`, 'POST', { labels: [STALE] });
      await client.request(`${path}/comments`, 'POST', { body });
    }
    return 'marked';
  }

  const events = await client.pages(`${path}/timeline`, { maxPages: TIMELINE_PAGE_LIMIT });
  const { labelAdded, warning, activityAfterWarning } = warningState(events);
  const current = await client.request(path);
  if (current.updated_at !== issue.updated_at || current.state !== 'open' || !current.pull_request ||
      !hasLabel(current, FEEDBACK) || hasLabel(current, BLOCKING) || !hasLabel(current, STALE)) return 'skipped';

  if (!labelAdded) return 'skipped';
  if (!warning || activityAfterWarning || Date.parse(current.updated_at) > Date.parse(warning)) {
    if (warning && (activityAfterWarning || Date.parse(current.updated_at) > Date.parse(warning))) {
      log(`Activity detected since stale warning - ${url}`);
    }
    if (!eligible(current, 5, now)) return warning || activityAfterWarning ? 'skipped' : 'pending';
    const body = warningBody(current.user?.login);
    log(`${mode === 'observe' ? '[Dry Run] ' : ''}Warning stale PR - ${url}`);
    if (mode !== 'observe') await client.request(`${path}/comments`, 'POST', { body });
    return 'warned';
  }
  if (!oldEnough(warning, 3, now) || !eligible(current, 3, now)) return 'pending';
  warningBody(current.user?.login);
  log(`${mode !== 'close' ? '[Dry Run] ' : ''}Closing stale PR - ${url}`);
  if (mode === 'close') {
    await client.request(`/pulls/${number}`, 'PATCH', { state: 'closed' });
    await client.request(`${path}/comments`, 'POST', {
      body: `Hello @${current.user.login},\n\nThis pull request has been automatically closed because the requested author feedback was not provided within 3 days of the stale warning.\n\n###### Template: msftbot/noRecentActivity/close`,
    });
  }
  return 'closed';
}

export function parseBatchSize(value) {
  if (value === undefined) return Infinity;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('WORKFLOW_BATCH_SIZE must be a positive integer');
  }
  return Number(value);
}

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
    const candidates = items.filter(item => item.pull_request).slice(0, batchSize);
    counts.candidates = candidates.length;
    counts.unprocessed = candidates.length;
    let remaining = await client.rateLimit();
    const ceiling = Math.floor(remaining / REQUESTS_PER_PR);
    log(`Core API requests remaining after search: ${remaining}; processing ceiling: ${ceiling} PRs (${REQUESTS_PER_PR} requests per PR)`);
    const limit = Math.min(candidates.length, ceiling);
    for (let index = 0; index < candidates.length; index++) {
      if (index % CHECK_INTERVAL === 0) {
        if (index > 0) remaining = await client.rateLimit();
        const nextBatch = Math.min(CHECK_INTERVAL, candidates.length - index);
        log(`Core API quota check: ${remaining} remaining; next batch: ${nextBatch} PRs`);
        if (index + nextBatch > limit || remaining < nextBatch * REQUESTS_PER_PR) {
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
        if (error.status === 403 || error.status === 429) throw error;
      } finally {
        counts.unprocessed--;
      }
    }
    if (counts.errors) throw new Error(`${counts.errors} pull request(s) failed`);
  } catch (error) {
    if (!counts.errors) counts.errors++;
    throw error;
  } finally {
    const summary = `## Stale pull request summary\n\nMode: ${mode}\n\n` +
      Object.entries(counts).map(([name, count]) => `- ${name}: ${count}`).join('\n') + '\n';
    log(summary);
    if (summaryPath) await appendFile(summaryPath, summary);
  }
  return counts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1 || !['observe', 'mark', 'close'].includes(args[0])) {
      throw new Error('Usage: node stale-pr.js <observe|mark|close>');
    }
    await run(createClient(process.env.GH_TOKEN, process.env.GH_REPOSITORY), Date.now(), {
      mode: args[0],
      batchSize: parseBatchSize(process.env.WORKFLOW_BATCH_SIZE),
      summaryPath: process.env.GITHUB_STEP_SUMMARY,
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
