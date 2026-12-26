import { setTimeout as sleep } from 'node:timers/promises';

export const MAX_RETRIES = 3;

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
  let observedReset = null;
  let budgetMargin = 0;

  function ensureBudget(requests, purpose = 'request') {
    // Keep the shutdown allowance outside every request's usable budget.
    if (observedRemaining < requests + budgetMargin) {
      const error = new Error(`Insufficient core API quota for ${purpose}: ${observedRemaining} remaining, ${requests + budgetMargin} required`);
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

  function updateCoreWindow(reset) {
    if (!Number.isSafeInteger(reset)) return;
    if (observedReset !== null && reset > observedReset && now() >= observedReset * 1000) {
      observedRemaining = Infinity;
    }
    observedReset = reset;
  }

  // Only definite throttle responses are retried; ambiguous writes are returned to the caller.
  async function request(path, { method = 'GET', body, root = false, beforeRetry = async () => {} } = {}) {
    let writeMayHaveSucceeded = false;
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
          observedRemaining = Math.max(0, observedRemaining - 1);
        }
        let response;
        try {
          if (method !== 'GET') writeMayHaveSucceeded = true;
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
        const rejected = [400, 401, 403, 404, 405, 410, 415, 422, 429].includes(response.status);
        if (!response.ok && rejected) writeMayHaveSucceeded = false;
        const header = response.headers?.get('x-ratelimit-remaining');
        const resource = response.headers?.get('x-ratelimit-resource');
        const reset = response.headers?.get('x-ratelimit-reset');
        if (!root && (!resource || resource === 'core') && header !== null && header !== undefined && /^\d+$/.test(header)) {
          if (reset && /^\d+$/.test(reset)) updateCoreWindow(Number(reset));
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
        error.ambiguousWrite = method !== 'GET' && !rejected;
        if (!retry || retry.delay === null || attempt >= MAX_RETRIES) throw error;
        const retryAt = now() + retry.delay;
        if (retryAt >= deadline) {
          error.message += `; retry after ${new Date(retryAt).toISOString()} exceeds workflow deadline`;
          throw error;
        }
        log(`Rate limited; retrying ${method} ${path.split('?')[0]} after ${new Date(retryAt).toISOString()}`);
        await wait(retry.delay);
        if (retry.primary) {
          observedRemaining = Infinity;
          if (!root) await rateLimit();
        }
        // Recheck state after backoff, even when the rejected write was safe to retry.
        if (method !== 'GET') await beforeRetry();
      }
    } catch (error) {
      if (method !== 'GET' && !writeMayHaveSucceeded) error.writeNotApplied = true;
      throw error;
    }
  }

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

  async function* pageIterator(path, { maxPages = 1000, perPage = 100 } = {}) {
    for (let page = 1; page <= maxPages; page++) {
      const separator = path.includes('?') ? '&' : '?';
      const items = await request(`${path}${separator}per_page=${perPage}&page=${page}`);
      if (!Array.isArray(items)) throw new Error('Expected paginated array');
      yield items;
      if (items.length < perPage) return;
    }
    throw new Error('Pagination limit exceeded');
  }

  async function rateLimit() {
    const result = await request('/rate_limit', { root: true });
    const remaining = result.resources?.core?.remaining;
    if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error('Invalid core rate limit');
    updateCoreWindow(result.resources.core.reset);
    observedRemaining = Math.min(observedRemaining, remaining);
    return observedRemaining;
  }
  return {
    request, pages, pageIterator, rateLimit, ensureBudget,
    setBudgetMargin: value => { budgetMargin = value; },
    remaining: () => observedRemaining,
    pullUrl: number => `https://github.com/${repository}/pull/${number}`,
  };
}
