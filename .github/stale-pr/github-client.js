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

  // Only definite throttle responses are retried; ambiguous writes are returned to the caller.
  async function request(path, { method = 'GET', body, root = false, beforeRetry = async () => {} } = {}) {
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
      // Recheck state after backoff, even when the rejected write was safe to retry.
      if (method !== 'GET') await beforeRetry();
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

  async function rateLimit() {
    const result = await request('/rate_limit', { root: true });
    const remaining = result.resources?.core?.remaining;
    if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error('Invalid core rate limit');
    observedRemaining = Math.min(observedRemaining, remaining);
    return observedRemaining;
  }
  return { request, pages, rateLimit, pullUrl: number => `https://github.com/${repository}/pull/${number}` };
}
