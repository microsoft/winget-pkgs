import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const DAY = 24 * 60 * 60 * 1000;
const FEEDBACK = 'Needs-Author-Feedback';
const STALE = 'No-Recent-Activity';
const BLOCKING = 'Blocking-Issue';
const MARKER = '<!-- winget-stale-pr-warning -->';
const WARNING = 'This pull request has been automatically marked as stale because it has been marked as requiring author feedback but has not had any recent activity. It will be closed if no further activity occurs **within 3 days of this comment**.';
const POLICY_BOT = 77245923;
const ACTIONS_BOT = 41898282;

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
  const base = `https://api.github.com/repos/${repository}`;
  let lastWrite = 0;
  async function request(path, method = 'GET', body) {
    if (method !== 'GET') {
      await sleep(Math.max(0, lastWrite + 1000 - Date.now()));
      lastWrite = Date.now();
    }
    const response = await fetchImpl(`${base}${path}`, {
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
    if (!response.ok) {
      const error = new Error(`GitHub API ${method} ${path.split('?')[0]} failed: ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }
  async function pages(path, stop = () => false) {
    const results = [];
    for (let page = 1; page <= 1000; page++) {
      const separator = path.includes('?') ? '&' : '?';
      const items = await request(`${path}${separator}per_page=100&page=${page}`);
      if (!Array.isArray(items)) throw new Error('Expected paginated array');
      results.push(...items);
      if (items.length < 100 || stop(items)) return results;
    }
    throw new Error('Pagination limit exceeded');
  }
  return { request, pages };
}

export async function processPullRequest(client, number, now = Date.now()) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number');
  const path = `/issues/${number}`;
  const issue = await client.request(path);
  if (!eligible(issue, 3, now)) return 'skipped';

  if (!hasLabel(issue, STALE)) {
    if (!eligible(issue, 5, now)) return 'skipped';
    const current = await client.request(path);
    if (current.updated_at !== issue.updated_at || !eligible(current, 5, now) ||
        hasLabel(current, STALE)) return 'skipped';
    const body = warningBody(current.user?.login);
    await client.request(`${path}/labels`, 'POST', { labels: [STALE] });
    await client.request(`${path}/comments`, 'POST', { body });
    return 'marked';
  }

  const events = await client.pages(`${path}/timeline`);
  const { labelAdded, warning, activityAfterWarning } = warningState(events);
  const current = await client.request(path);
  if (current.updated_at !== issue.updated_at || !eligible(current, 3, now) ||
      !hasLabel(current, STALE)) return 'skipped';

  if (!labelAdded) return 'skipped';
  if (!warning || activityAfterWarning || Date.parse(current.updated_at) > Date.parse(warning)) {
    if (!eligible(current, 5, now)) return 'skipped';
    await client.request(`${path}/comments`, 'POST', { body: warningBody(current.user?.login) });
    return 'warned';
  }
  if (!oldEnough(warning, 3, now)) return 'skipped';
  warningBody(current.user?.login);
  await client.request(`/pulls/${number}`, 'PATCH', { state: 'closed' });
  await client.request(`${path}/comments`, 'POST', {
    body: `Hello @${current.user.login},\n\nThis pull request has been automatically closed because the requested author feedback was not provided within 3 days of the stale warning.\n\n###### Template: msftbot/noRecentActivity/close`,
  });
  return 'closed';
}

export async function run(client, now = Date.now()) {
  const cutoff = now - 3 * DAY;
  const candidates = await client.pages(
    `/issues?state=open&labels=${encodeURIComponent(FEEDBACK)}&sort=updated&direction=asc`,
    items => items.some(item => Date.parse(item.updated_at) > cutoff),
  );
  let failures = 0;
  for (const issue of candidates) {
    if (!eligible(issue, 3, now)) continue;
    try {
      const result = await processPullRequest(client, issue.number, now);
      console.log(`#${issue.number}: ${result}`);
    } catch (error) {
      if (error.status === 403 || error.status === 429) throw error;
      failures++;
      console.error(`#${issue.number}: ${error.message}`);
    }
  }
  if (failures) throw new Error(`${failures} pull request(s) failed`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run(createClient(process.env.GH_TOKEN, process.env.GH_REPOSITORY));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
