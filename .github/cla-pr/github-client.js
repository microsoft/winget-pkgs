import { setTimeout as sleep } from 'node:timers/promises';

const MAX_RETRIES = 3;

function retryDelay(response, message, attempt, now) {
  if (![403, 429].includes(response.status)) return null;
  const remaining = response.headers?.get('x-ratelimit-remaining');
  const retryAfter = response.headers?.get('retry-after');
  const primary = remaining === '0';
  const secondary = response.status === 429 || retryAfter != null || /secondary rate limit|abuse detection/i.test(message);
  if (!primary && !secondary) return null;
  let delay = 0;
  if (primary) {
    const reset = Number(response.headers?.get('x-ratelimit-reset'));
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
  } else if (!primary) delay = 60000 * 2 ** attempt;
  if (secondary && attempt > 0) delay = Math.max(delay, 60000 * 2 ** attempt);
  return { delay, primary };
}

// Transport is adapted from stale-pr. Its clock, waits, and fetch are injected
// so tests can prove retries do not bypass the policy's mutation guards.
export function createClient(token, repository, fetchImpl = fetch, {
  now = Date.now, wait = sleep, deadline = Infinity, log = console.log,
} = {}) {
  if (!token || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository ?? '')) {
    throw new Error('Missing token or invalid repository');
  }
  let lastWrite = 0;
  let remaining = Infinity;
  let resetWindow = null;
  let margin = 0;

  function ensureBudget(requests, purpose = 'request') {
    if (remaining < requests + margin) {
      const error = new Error(`Insufficient core API quota for ${purpose}: ${remaining} remaining`);
      error.quota = true;
      throw error;
    }
  }
  function checkDeadline() {
    if (now() >= deadline) {
      const error = new Error('Workflow deadline reached');
      error.deadline = true;
      throw error;
    }
  }
  function updateWindow(reset) {
    if (!Number.isSafeInteger(reset)) return;
    if (resetWindow !== null && reset > resetWindow && now() >= resetWindow * 1000) remaining = Infinity;
    resetWindow = reset;
  }

  async function request(path, { method = 'GET', body, root = false, beforeRetry = async () => {} } = {}) {
    let mayHaveSucceeded = false;
    try {
      for (let attempt = 0; ; attempt++) {
        checkDeadline();
        if (method !== 'GET') {
          await wait(Math.max(0, lastWrite + 1000 - now()));
          checkDeadline();
          lastWrite = now();
        }
        if (!root) {
          ensureBudget(1);
          remaining = Math.max(0, remaining - 1);
        }
        if (method !== 'GET') mayHaveSucceeded = true;
        const response = await fetchImpl(`https://api.github.com${root ? '' : `/repos/${repository}`}${path}`, {
          method,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'user-agent': 'winget-cla-pr-policy',
            'x-github-api-version': '2022-11-28',
          },
          // A hung connection must not consume the reporting/upload reserve.
          signal: AbortSignal.timeout(Math.max(1, Math.min(60000, deadline - now()))),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const rejected = [400, 401, 403, 404, 405, 410, 415, 422, 429].includes(response.status);
        if (!response.ok && rejected) mayHaveSucceeded = false;
        const header = response.headers?.get('x-ratelimit-remaining');
        const resource = response.headers?.get('x-ratelimit-resource');
        const reset = response.headers?.get('x-ratelimit-reset');
        if (!root && (!resource || resource === 'core') && /^\d+$/.test(header ?? '')) {
          if (/^\d+$/.test(reset ?? '')) updateWindow(Number(reset));
          remaining = Math.min(remaining, Number(header));
        }
        if (response.ok) return response.status === 204 ? null : await response.json();
        const details = await response.json().catch(() => ({}));
        const retry = retryDelay(response, details.message ?? '', attempt, now());
        const error = new Error(`GitHub API ${method} ${path.split('?')[0]} failed: ${response.status}`);
        error.status = response.status;
        error.rateLimited = retry !== null;
        if (!retry || retry.delay === null || attempt >= MAX_RETRIES) throw error;
        if (now() + retry.delay >= deadline) {
          error.message += '; retry exceeds workflow deadline';
          throw error;
        }
        log(`Rate limited; retrying ${method} after ${retry.delay}ms`);
        await wait(retry.delay);
        if (retry.primary) {
          remaining = Infinity;
          if (!root) await rateLimit();
        }
        if (method !== 'GET') await beforeRetry();
      }
    } catch (error) {
      if (method !== 'GET') {
        error.ambiguousWrite = mayHaveSucceeded;
        if (!mayHaveSucceeded) error.writeNotApplied = true;
      }
      throw error;
    }
  }

  async function pages(path, { maxPages = 1000, perPage = 100, key } = {}) {
    const results = [];
    const ids = new Set();
    let total = null;
    for (let page = 1; page <= maxPages; page++) {
      const response = await request(`${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${page}`);
      const items = key === undefined ? response : response?.[key];
      if (!Array.isArray(items) || items.length > perPage) throw new Error('Invalid paginated array');
      if (key === undefined) {
        results.push(...items);
        if (items.length < perPage) return results;
        continue;
      }
      const count = response.total_count;
      if (!Number.isSafeInteger(count) || count < 0 || total !== null && count !== total) {
        throw new Error('Invalid or changed paginated total_count');
      }
      total = count;
      if (total > maxPages * perPage) throw new Error('Pagination limit exceeded');
      for (const item of items) {
        if (!Number.isSafeInteger(item?.id) || ids.has(item.id)) throw new Error('Invalid or duplicate paginated identity');
        ids.add(item.id);
      }
      results.push(...items);
      if (results.length > total || items.length < perPage && results.length < total) {
        throw new Error('Incomplete paginated response');
      }
      if (results.length === total) return results;
    }
    throw new Error('Pagination limit exceeded');
  }
  async function* pageIterator(path, { maxPages = 1000, perPage = 100 } = {}) {
    for (let page = 1; page <= maxPages; page++) {
      const items = await request(`${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${page}`);
      if (!Array.isArray(items) || items.length > perPage) throw new Error('Invalid candidate page');
      yield items;
      if (items.length < perPage) return;
    }
    throw new Error('Candidate pagination limit exceeded');
  }
  async function rateLimit() {
    const result = await request('/rate_limit', { root: true });
    const core = result.resources?.core;
    if (!Number.isSafeInteger(core?.remaining) || core.remaining < 0) throw new Error('Invalid core rate limit');
    updateWindow(core.reset);
    remaining = Math.min(remaining, core.remaining);
    return remaining;
  }
  return {
    request, pages, pageIterator, rateLimit, ensureBudget,
    setBudgetMargin: value => { margin = value; }, remaining: () => remaining,
    pullUrl: number => `https://github.com/${repository}/pull/${number}`,
  };
}
