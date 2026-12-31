import { CLA, OVERDUE, warningBody } from './policy.js';

export const NOW = Date.parse('2026-12-28T12:00:00Z');
export const OLD = '2026-12-01T12:00:00Z';
export const SHA = 'a'.repeat(40);
export const silent = () => {};
export const labels = (...names) => names.map(name => ({ name }));
export function pull(number = 1, overrides = {}) {
  return {
    number, state: 'open', created_at: OLD, updated_at: '2026-12-28T11:59:59Z',
    head: { sha: SHA }, user: { login: 'author' }, labels: labels(CLA), ...overrides,
  };
}
export function check(overrides = {}) {
  return {
    id: 100, name: 'license/cla', head_sha: SHA, started_at: OLD, completed_at: null,
    status: 'queued', conclusion: null,
    app: { id: 95686, slug: 'microsoft-github-policy-service' },
    output: { title: 'Contributor License Agreement is not agreed yet.' }, ...overrides,
  };
}
export function signed(overrides = {}) {
  return check({ status: 'completed', conclusion: 'success', completed_at: OLD, ...overrides });
}
export function labelEvent(name, id, createdAt = OLD, event = 'labeled') {
  return { id, event, label: { name }, created_at: createdAt };
}
export function warning(cycle = '10:11', createdAt = OLD, overrides = {}) {
  return {
    id: 12, event: 'commented', body: warningBody('author', cycle),
    actor: { id: 41898282, type: 'Bot' }, created_at: createdAt, updated_at: createdAt, ...overrides,
  };
}

// A mutable fake GitHub service: snapshots are cloned, writes update the
// timeline, and hooks inject concurrent changes or uncertain responses.
export function fakeAPI(prs = [pull()], { runs, events, hook = async () => {}, pageSize = 100 } = {}) {
  const state = new Map(prs.map(pr => [pr.number, structuredClone(pr)]));
  const timelines = new Map(prs.map(pr => [pr.number, [
    ...(pr.labels.some(label => label.name === CLA) ? [labelEvent(CLA, 10)] : []),
    ...(pr.labels.some(label => label.name === OVERDUE) ? [labelEvent(OVERDUE, 11)] : []),
  ]]));
  if (events) for (const [number, timeline] of events) timelines.set(number, structuredClone(timeline));
  const checks = new Map(prs.map(pr => [pr.number, [check()]]));
  if (runs) for (const [number, evidence] of runs) checks.set(number, structuredClone(evidence));
  const calls = [];
  let eventId = 1000;
  const record = async call => {
    calls.push(call);
    await hook(call, { state, timelines, checks, calls });
  };
  const api = {
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    ensureBudget() {},
    setBudgetMargin() {},
    async rateLimit() { await record({ method: 'GET', path: '/rate_limit' }); return 5000; },
    async request(path, options = {}) {
      const { method = 'GET', body } = options;
      const number = Number(path.match(/^\/(?:pulls|issues)\/(\d+)/)?.[1]);
      await record({ method, path, number, body, options });
      const pr = state.get(number);
      if (method === 'GET') return structuredClone(pr);
      if (!pr) throw new Error('PR missing');
      if (method === 'POST' && path.endsWith('/labels')) {
        for (const name of body.labels) {
          if (!pr.labels.some(label => label.name === name)) {
            pr.labels.push({ name });
            timelines.get(number).push(labelEvent(name, ++eventId, new Date(NOW).toISOString()));
          }
        }
      } else if (method === 'DELETE') {
        const name = decodeURIComponent(path.split('/').at(-1));
        pr.labels = pr.labels.filter(label => label.name !== name);
        timelines.get(number).push(labelEvent(name, ++eventId, new Date(NOW).toISOString(), 'unlabeled'));
      } else if (path.endsWith('/comments')) {
        timelines.get(number).push(warning('10:11', new Date(NOW).toISOString(), { id: ++eventId, body: body.body }));
      } else if (method === 'PATCH') pr.state = body.state;
      await hook({ method: 'APPLIED', path, number, body }, { state, timelines, checks, calls });
      return {};
    },
    async pages(path) {
      const number = path.startsWith('/issues/') ? Number(path.split('/')[2]) : null;
      await record({ method: 'GET', path, number });
      if (number) return structuredClone(timelines.get(number));
      // Each fake PR initially has the same head; infer the active inspection
      // from its preceding pull read instead of coupling tests to API internals.
      const previous = calls.slice(0, -1).findLast(call => /^\/pulls\/\d+$/.test(call.path));
      return structuredClone(checks.get(previous.number));
    },
    async *pageIterator(path) {
      const name = new URL(`https://example.test${path}`).searchParams.get('labels');
      for (let page = 0; ; page++) {
        await record({ method: 'PAGE', path, page });
        const candidates = [...state.values()].filter(pr => pr.state === 'open' &&
          pr.labels.some(label => label.name === name)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
        const items = candidates.slice(page * pageSize, (page + 1) * pageSize).map(pr => ({
          number: pr.number, created_at: pr.created_at, pull_request: {},
        }));
        yield structuredClone(items);
        if (items.length < pageSize) return;
      }
    },
  };
  return { api, state, checks, timelines, calls, writes: () => calls.filter(call => !['GET', 'PAGE'].includes(call.method)) };
}
