import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadCheckpoint, newCheckpoint, saveCheckpoint, validateCheckpoint } from './checkpoint.js';
import { discoverCheckpoint } from './discover-checkpoint.js';
import { createClient } from './github-client.js';
import { run, warningBody } from './stale-pr.js';

const now = Date.parse('2026-12-17T00:00:00Z');
const old = '2026-12-10T00:00:00Z';
const label = name => ({ name });
const issue = (number, extra = {}) => ({
  number, state: 'open', pull_request: {}, updated_at: old,
  user: { login: 'author' }, labels: [label('Needs-Author-Feedback')], ...extra,
});
const event = { id: 42, event: 'labeled', label: label('No-Recent-Activity'), created_at: old };
const silent = () => {};

function quotaClient(initial, issues, { dropAfterLabel = false, ambiguousComment = false, deadlineAfterLabel = false } = {}) {
  let remaining = initial;
  let time = 1000000;
  const writes = [];
  const state = new Map(issues.map(item => [item.number, structuredClone(item)]));
  const client = createClient('token', 'owner/repo', async (url, options) => {
    const path = new URL(url).pathname.replace('/repos/owner/repo', '');
    if (path === '/rate_limit') {
      return { ok: true, status: 200, json: async () => ({ resources: { core: { remaining } } }) };
    }
    remaining--;
    let data;
    if (path === '/issues') data = issues;
    else {
      const number = Number(path.split('/')[2]);
      const current = state.get(number);
      if (options.method !== 'GET') writes.push(path);
      if (path.endsWith('/labels')) {
        current.labels.push(label('No-Recent-Activity'));
        if (dropAfterLabel) remaining = 0;
        if (deadlineAfterLabel) time = 1000020;
        data = {};
      } else if (path.startsWith('/issues/') && path.endsWith('/comments')) {
        if (ambiguousComment) throw new Error('connection lost');
        data = {};
      }
      else if (path.endsWith('/timeline')) data = [event];
      else if (path.startsWith('/pulls/') && path.endsWith('/comments')) data = [];
      else data = current;
    }
    return {
      ok: true, status: 200,
      headers: new Headers({ 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-resource': 'core' }),
      json: async () => structuredClone(data),
    };
  }, { now: () => time, wait: async () => {}, deadline: 1000010, log: silent });
  return { client, writes };
}

test('actual quota consumption permits many inexpensive observations', async () => {
  const { client, writes } = quotaClient(200, Array.from({ length: 80 }, (_, i) => issue(i + 1)));
  const counts = await run(client, now, { log: silent });
  assert.equal(counts.marked, 80);
  assert.deepEqual(writes, []);
});

test('marking reserves the normal label and warning path before writing', async () => {
  const insufficient = quotaClient(31, [issue(1)]);
  const logs = [];
  await assert.rejects(run(insufficient.client, now, { mode: 'mark', log: message => logs.push(message) }), /quota for mark and warning/);
  assert.deepEqual(insufficient.writes, []);
  assert.match(logs.at(-1), /\| \[#1\]\(https:\/\/github\.com\/owner\/repo\/pull\/1\) \| Unprocessed \| Insufficient core API quota for mark and warning/);
  const sufficient = quotaClient(32, [issue(1)]);
  const counts = await run(sufficient.client, now, { mode: 'mark', log: silent });
  assert.equal(counts.marked, 1);
  assert.deepEqual(sufficient.writes, ['/issues/1/labels', '/issues/1/comments']);
});

test('a quota drop after labeling retains the PR for recovery', async t => {
  t.mock.method(console, 'error', silent);
  const { client, writes } = quotaClient(100, [issue(1)], { dropAfterLabel: true });
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  await assert.rejects(run(client, now, { mode: 'mark', checkpoint, log: silent }), /quota/);
  assert.deepEqual(writes, ['/issues/1/labels']);
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: false, pendingLabel: true }]);
});

test('a deadline after labeling stops and retains the PR for recovery', async t => {
  t.mock.method(console, 'error', silent);
  const { client, writes } = quotaClient(100, [issue(1)], { deadlineAfterLabel: true });
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  await assert.rejects(run(client, now, { mode: 'mark', checkpoint, log: silent }), /deadline/);
  assert.deepEqual(writes, ['/issues/1/labels']);
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: false, pendingLabel: true }]);
});

test('an unresolved warning is retained for manual follow-up across modes', async t => {
  t.mock.method(console, 'error', silent);
  const { client } = quotaClient(100, [issue(1)], { ambiguousComment: true });
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  await assert.rejects(run(client, now, { mode: 'mark', checkpoint, log: silent }), /pull request\(s\) failed/);
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: true, pendingLabel: true, pendingWarning: 42 }]);
  assert.deepEqual(checkpoint.manual, [1]);
});

test('a definitively rejected warning clears its guard and is repaired on retry', async t => {
  t.mock.method(console, 'error', silent);
  const current = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  let timeline = [event];
  let attempts = 0;
  const client = createClient('token', 'owner/repo', async (url, options) => {
    const path = new URL(url).pathname.replace('/repos/owner/repo', '');
    if (path === '/rate_limit') return { ok: true, status: 200, json: async () => ({ resources: { core: { remaining: 500 } } }) };
    if (options.method === 'POST') {
      attempts++;
      if (attempts === 1) return { ok: false, status: 422, json: async () => ({ message: 'Rejected' }) };
      timeline = [event, { event: 'commented', actor: { id: 41898282, type: 'Bot' },
        body: JSON.parse(options.body).body, created_at: old }];
      return { ok: true, status: 201, json: async () => ({}) };
    }
    const data = path === '/issues' ? [current] : path.endsWith('/timeline') ? timeline :
      path.startsWith('/pulls/') ? [] : current;
    return { ok: true, status: 200, json: async () => structuredClone(data) };
  }, { now: () => now, wait: async () => {}, log: silent });
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 1, manual: false, pendingLabel: true });
  await assert.rejects(run(client, now, { mode: 'mark', checkpoint, log: silent }), /pull request\(s\) failed/);
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: false, pendingLabel: true }]);
  assert.deepEqual(checkpoint.manual, []);
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.equal(attempts, 2);
  assert.deepEqual(checkpoint.retry, []);
});

test('write outcomes distinguish confirmed rejections from ambiguous failures', async t => {
  for (const kind of ['422', '429', 'beforeRetry', 'quota', 'deadline', 'network', '500', 'parse']) {
    await t.test(kind, async () => {
      let time = 0;
      const client = createClient('token', 'owner/repo', async url => {
        if (new URL(url).pathname === '/rate_limit') {
          return { ok: true, status: 200, json: async () => ({ resources: { core: { remaining: 0 } } }) };
        }
        if (kind === 'network') throw new Error('connection lost');
        if (kind === 'parse') return { ok: true, status: 201, json: async () => { throw new Error('invalid JSON'); } };
        const status = kind === 'beforeRetry' ? 429 : Number(kind);
        return { ok: false, status, headers: new Headers({ 'retry-after': '0' }), json: async () => ({}) };
      }, { now: () => time, wait: async ms => { time += ms; }, deadline: kind === 'deadline' ? 0 : Infinity, log: silent });
      if (kind === 'quota') await client.rateLimit();
      await assert.rejects(client.request('/issues/1/comments', {
        method: 'POST',
        beforeRetry: async () => { if (kind === 'beforeRetry') throw new Error('recheck aborted'); },
      }), error => {
        const definite = ['422', '429', 'beforeRetry', 'quota', 'deadline'].includes(kind);
        assert.equal(error.writeNotApplied === true, definite);
        if (!definite) assert.equal(error.ambiguousWrite, true);
        return true;
      });
    });
  }
});

test('an interrupted warning write is reconciled or sent to manual follow-up, never posted twice', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stale-warning-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkpointPath = join(directory, 'checkpoint.json');
  const current = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  let timeline = [event];
  let inFlight;
  let writes = 0;
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => path.startsWith('/issues?') || path.startsWith('/pulls/') ? [] : timeline,
    request: async (path, options = {}) => {
      if (options.method === 'POST' && path.endsWith('/comments')) {
        inFlight = JSON.parse(await readFile(checkpointPath, 'utf8'));
        writes++;
        timeline = [event, {
          event: 'commented', actor: { id: 41898282, type: 'Bot' },
          body: options.body.body, created_at: old,
        }];
        return {};
      }
      return current;
    },
  };
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 1, manual: false, pendingLabel: true });
  await run(client, now, { mode: 'mark', checkpoint, checkpointPath, log: silent });
  assert.deepEqual(inFlight.retry, [{ number: 1, manual: false, pendingLabel: true, pendingWarning: 42 }]);
  assert.deepEqual(checkpoint.retry, []);
  const missing = structuredClone(inFlight);
  const visible = structuredClone(inFlight);
  const changedCycle = structuredClone(inFlight);
  await run(client, now, { mode: 'mark', checkpoint: visible, log: silent });
  assert.deepEqual(visible.retry, []);
  timeline = [{ ...event, id: 43 }, timeline[1]];
  await run(client, now, { mode: 'mark', checkpoint: changedCycle, log: silent });
  assert.deepEqual(changedCycle.manual, [1]);
  timeline = [event];
  await run(client, now, { mode: 'mark', checkpoint: missing, log: silent });
  assert.deepEqual(missing.manual, [1]);
  assert.equal(missing.retry[0].pendingWarning, 42);
  assert.equal(writes, 1);
});

test('out-of-scope pending labels remain visible for manual follow-up', async t => {
  const stale = label('No-Recent-Activity');
  const cases = [
    ['feedback removed', issue(1, { labels: [stale] })],
    ['blocking label added', issue(1, { labels: [label('Needs-Author-Feedback'), stale, label('Blocking-Issue')] })],
    ['PR closed', issue(1, { state: 'closed', labels: [label('Needs-Author-Feedback'), stale] })],
  ];
  for (const [name, current] of cases) {
    await t.test(name, async () => {
      const checkpoint = newCheckpoint('owner/repo', 'mark');
      checkpoint.retry.push({ number: 1, manual: false, pendingLabel: true });
      const client = {
        rateLimit: async () => 5000,
        pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
        pages: async () => [],
        request: async () => current,
      };
      const logs = [];
      await run(client, now, { mode: 'mark', checkpoint, log: message => logs.push(message) });
      assert.deepEqual(checkpoint.retry, [{ number: 1, manual: true, pendingLabel: true }]);
      assert.deepEqual(checkpoint.manual, [1]);
      assert.match(logs.at(-1), /stale label needs manual follow-up/);
      await run(client, now, { mode: 'mark', checkpoint, log: silent });
      assert.deepEqual(checkpoint.manual, [1]);
    });
  }
});

test('pending label is rechecked even when the candidate listing appears recent and unlabeled', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 1, manual: false, pendingLabel: true });
  const listing = issue(1, { updated_at: '2026-12-16T00:00:00Z' });
  const current = issue(1, { labels: [label('No-Recent-Activity')] });
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async () => [listing],
    request: async () => current,
  };
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.manual, [1]);
});

test('out-of-scope retry clears when the stale label was already removed', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 1, manual: false, pendingLabel: true });
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async () => [],
    request: async () => issue(1, { labels: [] }),
  };
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.retry, []);
  assert.deepEqual(checkpoint.manual, []);
});

test('out-of-scope deferred activity reviews remain visible for manual follow-up', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 1, manual: false, pendingReview: true });
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async () => [],
    request: async () => issue(1, { labels: [label('No-Recent-Activity')] }),
  };
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: true, pendingReview: true }]);
  assert.deepEqual(checkpoint.manual, [1]);
});

test('scope changes during a pending-label recheck retain manual follow-up', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 1, manual: false, pendingLabel: true });
  const labels = [label('Needs-Author-Feedback'), label('No-Recent-Activity')];
  let reads = 0;
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => path.startsWith('/issues?') || path.startsWith('/pulls/') ? [] : [event],
    request: async () => issue(1, { labels: ++reads === 1 ? labels : [...labels, label('Blocking-Issue')] }),
  };
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.manual, [1]);
});

test('incomplete evidence retains a pending stale label for another recheck', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 1, manual: false, pendingLabel: true });
  const current = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async () => [],
    request: async () => current,
  };
  const logs = [];
  await run(client, now, { mode: 'mark', checkpoint, log: message => logs.push(message) });
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: false, pendingLabel: true }]);
  assert.match(logs.at(-1), /pending stale-label recheck queued/);
});

test('equal timestamps resume across pages without relying on issue-number ordering', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'observe');
  const items = [issue(9), issue(3), issue(7)];
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    async *pageIterator() { yield items.slice(0, 2); yield items.slice(2); },
    request: async path => issue(Number(path.split('/').at(-1))),
  };
  const order = [];
  for (let i = 0; i < 3; i++) {
    await run(client, now, {
      batchSize: 1, checkpoint,
      log: line => { if (line.startsWith('[Dry Run] Marking')) order.push(Number(line.split('/').at(-1))); },
    });
  }
  assert.deepEqual(order, [9, 3, 7]);
});

test('a one-action cap alternates failed retries and fresh PRs across runs', async t => {
  t.mock.method(console, 'error', silent);
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  const issues = new Map([1, 2].map(number => [number, issue(number)]));
  const attempted = [];
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    async *pageIterator() { yield [issue(1), issue(2)]; },
    pages: async path => path.startsWith('/pulls/') ? [] : [event],
    async request(path, options = {}) {
      const number = Number(path.split('/')[2]);
      if (path.endsWith('/labels')) {
        attempted.push(number);
        if (number === 1) throw new Error('injected failure');
        issues.get(number).labels.push(label('No-Recent-Activity'));
        return {};
      }
      if (options.method === 'POST') return {};
      return structuredClone(issues.get(number));
    },
  };
  await assert.rejects(run(client, now, { mode: 'mark', batchSize: 1, checkpoint, log: silent }));
  await assert.rejects(run(client, now, { mode: 'mark', batchSize: 1, checkpoint, log: silent }));
  await run(client, now, { mode: 'mark', batchSize: 1, checkpoint, log: silent });
  assert.deepEqual(attempted, [1, 1, 2]);
});

test('recent stale-labeled PRs still receive missing-warning inspection', async () => {
  const recent = issue(1, {
    updated_at: '2026-12-16T00:00:00Z',
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
  });
  const client = {
    rateLimit: async () => 5000,
    pages: async path => path.startsWith('/issues?') ? [recent] :
      path.startsWith('/pulls/') ? [] : [{ ...event, created_at: recent.updated_at }],
    request: async () => recent,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
  };
  const counts = await run(client, now, { log: silent });
  assert.equal(counts.warned, 1);
});

test('mark mode does not spend the action cap on a dry-run closure', async () => {
  const stale = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const warning = {
    event: 'commented', actor: { id: 41898282 }, created_at: old,
    body: 'This pull request has been automatically marked as stale because it has been marked as requiring author feedback but has not had any recent activity. It will be closed if no further activity occurs **within 3 days of this comment**.\n<!-- winget-stale-pr-warning -->',
  };
  const second = issue(2);
  const client = {
    rateLimit: async () => 5000,
    pages: async path => path.startsWith('/issues?') ? [stale, second] : [event, warning],
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    request: async (path, options = {}) => {
      if (options.method === 'POST' && path.endsWith('/labels')) {
        second.labels.push(label('No-Recent-Activity'));
        return {};
      }
      if (options.method === 'POST') return {};
      return path.startsWith('/issues/1') ? stale : second;
    },
  };
  // The new PR's warning needs its own fresh label-cycle timeline.
  client.pages = async path => path.startsWith('/issues?') ? [stale, second] :
    path.startsWith('/pulls/') ? [] :
    path.startsWith('/issues/1') ? [event, warning] : [event];
  const counts = await run(client, now, { mode: 'mark', batchSize: 1, log: silent });
  assert.equal(counts.closed, 1);
  assert.equal(counts.marked, 1);
});

test('label removals do not consume the action cap, but scanning stops at the cap', async () => {
  const stale = number => issue(number, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const items = [stale(1), issue(2), stale(3)];
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  const writes = [];
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => path.startsWith('/issues?') ? items :
      path.startsWith('/pulls/') ? [] : path.startsWith('/issues/1/') ? [event, human] : [event],
    async request(path, options = {}) {
      const number = Number(path.split('/')[2]);
      const current = items[number - 1];
      if (options.method === 'DELETE') {
        writes.push(`remove ${number}`);
        current.labels = current.labels.filter(item => item.name !== 'No-Recent-Activity');
      } else if (options.method === 'POST' && path.endsWith('/labels')) {
        writes.push(`mark ${number}`);
        current.labels.push(label('No-Recent-Activity'));
      } else if (options.method === 'POST') writes.push(`warn ${number}`);
      return structuredClone(current);
    },
  };
  const logs = [];
  const counts = await run(client, now, { mode: 'mark', batchSize: 1, log: line => logs.push(line) });
  assert.deepEqual(writes, ['remove 1', 'mark 2', 'warn 2']);
  assert.equal(counts.removed, 1);
  assert.equal(counts.marked, 1);
  assert.equal(counts.unprocessed, 1);
  assert.match(logs.at(-1), /Already marked,Did remove stale label,1/);
  assert.match(logs.at(-1), /\| \[#1\].* \| Removed stale label \| Meaningful activity after stale label \|/);
  assert.match(logs.at(-1), /actionable attempts: 1/);
});

test('a failed removal is retained for retry without consuming the action cap', async t => {
  t.mock.method(console, 'error', silent);
  const stale = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => path.startsWith('/issues?') ? [stale] : path.startsWith('/pulls/') ? [] : [event, human],
    request: async (path, options = {}) => {
      if (options.method === 'DELETE') throw new Error('removal failed');
      return stale;
    },
  };
  const logs = [];
  await assert.rejects(run(client, now, { mode: 'mark', checkpoint, log: line => logs.push(line) }));
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: false }]);
  assert.match(logs.at(-1), /actionable attempts: 0/);
});

test('out-of-order and invalid timestamps reset the cursor after exhausting candidates', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'observe');
  checkpoint.cursor = { updatedAt: '2026-12-07T00:00:00Z', numbers: [99] };
  const first = issue(1, { updated_at: '2026-12-09T00:00:00Z' });
  const backward = issue(2, { updated_at: '2026-12-08T00:00:00Z' });
  const invalid = issue(3, { updated_at: 'invalid' });
  const items = [first, backward, invalid];
  const client = {
    rateLimit: async () => 5000,
    pages: async () => items,
    request: async path => items.find(item => item.number === Number(path.split('/').at(-1))),
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
  };
  const firstLogs = [];
  const firstCounts = await run(client, now, { checkpoint, log: message => firstLogs.push(message) });
  assert.equal(firstCounts.candidates, 3);
  assert.equal(checkpoint.cursor, null);
  assert.match(firstLogs.join('\n'), /resetting cursor so the next run restarts from the beginning/);
  assert.match(firstLogs.at(-1), /Pass: incomplete/);

  const secondCounts = await run(client, now, { checkpoint, log: silent });
  assert.equal(secondCounts.candidates, 3);
});

test('ordering anomalies reset the cursor before an action-limit stop and allow progress next run', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.cursor = { updatedAt: '2026-12-07T00:00:00Z', numbers: [99] };
  const recent = issue(1, { updated_at: '2026-12-16T00:00:00Z' });
  const firstAction = issue(2, { updated_at: '2026-12-09T00:00:00Z' });
  const nextAction = issue(3, { updated_at: '2026-12-10T00:00:00Z' });
  const states = new Map([recent, firstAction, nextAction].map(item => [item.number, structuredClone(item)]));
  const timelines = new Map();
  let searches = 0;
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    async pages(path) {
      if (path.startsWith('/issues?')) {
        searches++;
        return searches === 1 ?
          [recent, firstAction, nextAction] :
          [nextAction, recent, states.get(2)];
      }
      if (path.endsWith('/timeline')) return timelines.get(Number(path.split('/')[2])) ?? [];
      if (path.startsWith('/pulls/')) return [];
      return [];
    },
    async request(path, options = {}) {
      const number = Number(path.split('/')[2]);
      const current = states.get(number);
      if (options.method === 'POST' && path.endsWith('/labels')) {
        current.labels.push(label('No-Recent-Activity'));
        current.updated_at = '2026-12-17T00:00:00Z';
        timelines.set(number, [{
          id: number * 10, event: 'labeled', label: label('No-Recent-Activity'),
          created_at: current.updated_at,
        }]);
        return {};
      }
      if (options.method === 'POST' && path.endsWith('/comments')) {
        timelines.get(number).push({
          event: 'commented', actor: { id: 41898282 }, created_at: current.updated_at,
          body: 'This pull request has been automatically marked as stale because it has been marked as requiring author feedback but has not had any recent activity. It will be closed if no further activity occurs **within 3 days of this comment**.\n<!-- winget-stale-pr-warning -->',
        });
        return {};
      }
      return structuredClone(current);
    },
  };

  const firstLogs = [];
  const firstCounts = await run(client, now, {
    mode: 'mark', batchSize: 1, checkpoint, log: message => firstLogs.push(message),
  });
  assert.equal(firstCounts.marked, 1);
  assert.equal(firstCounts.unprocessed, 1);
  assert.equal(checkpoint.cursor, null);
  assert.match(firstLogs.join('\n'), /ordering or timestamp anomaly; resetting cursor/);

  const secondCounts = await run(client, now, { mode: 'mark', batchSize: 1, checkpoint, log: silent });
  assert.equal(secondCounts.marked, 1);
  assert.equal(checkpoint.cursor.updatedAt, nextAction.updated_at);
});

test('manual follow-up prevents another mode from replaying an uncertain warning', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'close');
  checkpoint.manual.push(1);
  const logs = [];
  const client = {
    rateLimit: async () => 5000,
    pages: async () => [issue(1)],
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    request: async () => assert.fail('Manual follow-up must not be replayed'),
  };
  const counts = await run(client, now, { mode: 'close', checkpoint, log: message => logs.push(message) });
  assert.equal(counts.candidates, 1);
  assert.equal(counts.skipped, 1);
  assert.match(logs.at(-1), /Candidates,Skipped,1/);
  assert.ok(logs.at(-1).includes('| [#1](https://github.com/owner/repo/pull/1) | Skipped | Manual follow-up required for an unresolved action |'));
});

test('budget tracking ignores unrelated rate-limit resources and refreshes after reset', async () => {
  let time = 100000;
  let requests = 0;
  const client = createClient('token', 'owner/repo', async url => {
    if (new URL(url).pathname === '/rate_limit') {
      return { ok: true, status: 200, json: async () => ({
        resources: { core: time < 120000 ? { remaining: 10, reset: 120 } : { remaining: 100, reset: 180 } },
      }) };
    }
    requests++;
    return {
      ok: true, status: 200, headers: new Headers({
        'x-ratelimit-resource': 'search', 'x-ratelimit-remaining': '0',
      }), json: async () => ({}),
    };
  }, { now: () => time });
  assert.equal(await client.rateLimit(), 10);
  await client.request('/issues/1');
  assert.equal(client.remaining(), 9);
  time = 121000;
  assert.equal(await client.rateLimit(), 100);
  assert.equal(requests, 1);
});

test('core response headers advance the rate-limit window after reset', async () => {
  let time = 100000;
  const client = createClient('token', 'owner/repo', async url => {
    if (new URL(url).pathname === '/rate_limit') {
      return { ok: true, status: 200, json: async () => ({ resources: { core: { remaining: 10, reset: 120 } } }) };
    }
    return {
      ok: true, status: 200,
      headers: new Headers({ 'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '99', 'x-ratelimit-reset': '180' }),
      json: async () => ({}),
    };
  }, { now: () => time });
  await client.rateLimit();
  time = 121000;
  await client.request('/issues/1');
  assert.equal(client.remaining(), 99);
});

test('checkpoint validation resets progress on mode changes and checks provenance', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stale-checkpoint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.json');
  const source = { runId: 10, attempt: 2, sha: 'a'.repeat(40) };
  const state = newCheckpoint('owner/repo', 'mark', source);
  state.retry.push({ number: 123, manual: false });
  state.retry.push({ number: 124, manual: false, pendingLabel: true });
  state.retry.push({ number: 125, manual: false, pendingReview: true });
  state.retry.push({ number: 126, manual: false, pendingWarning: 42 });
  state.manual.push(456);
  state.cursor = { updatedAt: old, numbers: [123] };
  state.turn = 'retry';
  await saveCheckpoint(path, state);
  assert.deepEqual(await loadCheckpoint(path, 'owner/repo', 'mark', source, silent), state);
  assert.equal(validateCheckpoint(state, 'owner/repo', 'observe', source), false);
  assert.equal(validateCheckpoint(state, 'owner/repo', 'mark', { ...source, attempt: 1 }), false);
  const invalid = structuredClone(state);
  invalid.retry[3].pendingWarning = '42';
  assert.equal(validateCheckpoint(invalid, 'owner/repo', 'mark', source), false);
  assert.deepEqual(await loadCheckpoint(path, 'owner/repo', 'observe', source, silent), {
    ...newCheckpoint('owner/repo', 'observe'), manual: [456],
    retry: state.retry.slice(1),
  });
  assert.deepEqual(await loadCheckpoint(path, 'owner/repo', 'observe', { ...source, attempt: 1 }, silent),
    newCheckpoint('owner/repo', 'observe'));
  await writeFile(path, '{broken');
  assert.deepEqual(await loadCheckpoint(path, 'owner/repo', 'mark', source, silent), newCheckpoint('owner/repo', 'mark'));
  assert.equal(typeof await readFile(path, 'utf8'), 'string');
});

test('mode changes preserve pending warning repair without observation clearing it', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stale-mode-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.json');
  const original = newCheckpoint('owner/repo', 'mark');
  original.retry.push({ number: 1, manual: false, pendingLabel: true });
  await saveCheckpoint(path, original);
  const current = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  let warnings = 0;
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => path.startsWith('/issues?') || path.startsWith('/pulls/') ? [] : [event],
    request: async (path, options = {}) => {
      if (options.method === 'POST') warnings++;
      return current;
    },
  };
  const observation = await loadCheckpoint(path, 'owner/repo', 'observe', null, silent);
  await run(client, now, { mode: 'observe', checkpoint: observation, checkpointPath: path, log: silent });
  assert.equal(warnings, 0);
  assert.deepEqual(observation.retry, [{ number: 1, manual: false, pendingLabel: true }]);
  const marking = await loadCheckpoint(path, 'owner/repo', 'mark', null, silent);
  await run(client, now, { mode: 'mark', checkpoint: marking, log: silent });
  assert.equal(warnings, 1);
  assert.deepEqual(marking.retry, []);
});

test('observation preserves a pending review when cleanup is only simulated', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'observe');
  checkpoint.retry.push({ number: 1, manual: false, pendingLabel: true, pendingReview: true });
  const current = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => path.endsWith('/timeline') ?
      [event, { event: 'commented', actor: { id: 41898282, type: 'Bot' }, body: warningBody('author'), created_at: old },
        { event: 'reviewed', user: { type: 'User' }, submitted_at: old }] : [],
    request: async (path, options = {}) => {
      assert.equal(options.method, undefined);
      return current;
    },
  };
  await run(client, now, { mode: 'observe', checkpoint, log: silent });
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: false, pendingReview: true }]);
});

test('mode changes never replay an unresolved warning write', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stale-uncertain-mode-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.json');
  const initial = newCheckpoint('owner/repo', 'mark');
  initial.retry.push({ number: 1, manual: false, pendingLabel: true, pendingWarning: 42 });
  await saveCheckpoint(path, initial);
  const current = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  let writes = 0;
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => path.endsWith('/timeline') ? [event] : [],
    request: async (path, options = {}) => {
      if (options.method) writes++;
      return current;
    },
  };
  const observe = await loadCheckpoint(path, 'owner/repo', 'observe', null, silent);
  await run(client, now, { mode: 'observe', checkpoint: observe, checkpointPath: path, log: silent });
  const close = await loadCheckpoint(path, 'owner/repo', 'close', null, silent);
  await run(client, now, { mode: 'close', checkpoint: close, log: silent });
  assert.equal(writes, 0);
  assert.deepEqual(close.manual, [1]);
  assert.deepEqual(close.retry, [{ number: 1, manual: true, pendingLabel: true, pendingWarning: 42 }]);
});

test('manual follow-up checks are bounded and rotate without forgetting uncertain writes', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  for (let number = 1; number <= 12; number++) {
    checkpoint.manual.push(number);
    checkpoint.retry.push({ number, manual: true, pendingLabel: true, ...(number === 2 ? { pendingWarning: 42 } : {}) });
  }
  const reads = [];
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async () => [],
    request: async path => {
      const number = Number(path.split('/').at(-1));
      reads.push(number);
      if (number === 3) return issue(number, { labels: undefined });
      if (number === 4) return issue(number, { labels: [label('No-Recent-Activity')] });
      return issue(number);
    },
  };
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.equal(reads.length, 10);
  assert.deepEqual(checkpoint.manual, [11, 12, 2, 3, 4]);
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.manual, [2, 3, 4]);
  assert.equal(checkpoint.retry.find(item => item.number === 2).pendingWarning, 42);
});

test('manual uncertain warning is released only after the same cycle proves it exists', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 1, manual: true, pendingLabel: true, pendingReview: true, pendingWarning: 42 });
  checkpoint.manual.push(1, 2);
  const current = issue(1, { labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  let cycle = 43;
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => path.endsWith('/timeline') ?
      [{ ...event, id: cycle }, { event: 'commented', actor: { id: 41898282, type: 'Bot' },
        body: warningBody('author'), created_at: old }] : [],
    request: async () => current,
  };
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.manual, [1, 2]);
  cycle = 42;
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.manual, [2]);
  assert.deepEqual(checkpoint.retry, [{ number: 1, manual: false, pendingReview: true }]);
});

test('manual rechecks retain scope changes and stop safely when quota is exhausted', async () => {
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.manual.push(1, 2);
  checkpoint.retry.push({ number: 1, manual: true, pendingLabel: true });
  checkpoint.retry.push({ number: 2, manual: true, pendingLabel: true });
  let quota = false;
  let reopened = false;
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async () => [],
    ensureBudget: () => { if (!quota) throw Object.assign(new Error('quota'), { quota: true }); },
    request: async path => {
      const number = Number(path.split('/').at(-1));
      return number === 1 && !reopened ?
        issue(number, { state: 'closed', labels: [label('No-Recent-Activity')] }) : issue(number);
    },
  };
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.manual, [1, 2]);
  quota = true;
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.manual, [1]);
  reopened = true;
  await run(client, now, { mode: 'mark', checkpoint, log: silent });
  assert.deepEqual(checkpoint.manual, []);
});

test('artifact discovery verifies repository, workflow, branch and attempt metadata', async () => {
  const sha = 'a'.repeat(40);
  const artifact = {
    id: 8, name: 'stale-pr-checkpoint', expired: false,
    created_at: '2026-12-17T00:00:00Z',
    workflow_run: { id: 5, head_branch: 'master', head_sha: sha, repository_id: 1, head_repository_id: 1 },
  };
  const validRun = {
    id: 5, status: 'completed', path: '.github/workflows/stale-pull-requests.yml', head_branch: 'master',
    head_sha: sha, repository: { full_name: 'owner/repo', id: 1 },
    head_repository: { full_name: 'owner/repo', id: 1 }, run_attempt: 2,
  };
  const paths = [];
  const client = { request: async path => {
    paths.push(path);
    return path.startsWith('/actions/artifacts?') ? { artifacts: [artifact] } : validRun;
  } };
  const options = { repository: 'owner/repo', runId: 6, branch: 'master' };
  assert.deepEqual(await discoverCheckpoint(client, options), {
    artifactId: 8, runId: 5, attempt: 2, sha,
  });
  const query = new URL(paths[0], 'https://api.github.com').searchParams;
  assert.equal(query.get('name'), 'stale-pr-checkpoint');
  assert.equal(query.get('per_page'), '100');
  assert.equal(query.get('page'), '1');
  validRun.path = '.github/workflows/other.yml';
  assert.equal(await discoverCheckpoint(client, options), null);
  client.request = async () => { throw new Error('permission denied'); };
  await assert.rejects(discoverCheckpoint(client, options), /permission denied/);
});

test('checkpoint discovery stops after one full page without a valid artifact', async () => {
  const paths = [];
  const client = { request: async path => {
    paths.push(path);
    return { artifacts: Array.from({ length: 100 }, (_, id) => ({
      id: id + 1, name: 'stale-pr-checkpoint', expired: true,
    })) };
  } };
  assert.equal(await discoverCheckpoint(client, {
    repository: 'owner/repo', runId: 1, branch: 'master',
  }), null);
  assert.equal(paths.length, 1);
});
