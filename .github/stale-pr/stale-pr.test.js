import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClient, warningState, eligible, parseBatchSize, processPullRequest, run, warningBody } from './stale-pr.js';

const now = Date.parse('2026-12-17T00:00:00Z');
const old = '2026-12-10T00:00:00Z';
const label = name => ({ name });
const makeIssue = (overrides = {}) => ({
  number: 123,
  state: 'open',
  pull_request: {},
  labels: [label('Needs-Author-Feedback')],
  updated_at: old,
  user: { login: 'author' },
  ...overrides,
});
const labeled = { event: 'labeled', label: label('No-Recent-Activity') };
const comment = (actor = 41898282, createdAt = old) => ({
  event: 'commented',
  actor: { id: actor },
  body: warningBody('author'),
  created_at: createdAt,
});
function fakeClient(issue, events = [], finalIssue = issue) {
  const calls = [];
  let reads = 0;
  return {
    calls,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    async request(path, method = 'GET', body) {
      calls.push({ path, method, body });
      if (method === 'GET') return reads++ === 0 ? issue : finalIssue;
      return {};
    },
    async pages() {
      return events;
    },
  };
}

test('only inactive open PRs needing feedback without a blocking issue are eligible', () => {
  assert.equal(eligible(makeIssue(), 5, now), true);
  assert.equal(eligible(makeIssue({ pull_request: undefined }), 5, now), false);
  assert.equal(eligible(makeIssue({ state: 'closed' }), 5, now), false);
  assert.equal(eligible(makeIssue({ labels: [label('Needs-Author-Feedback'), label('Blocking-Issue')] }), 5, now), false);
  assert.equal(eligible(makeIssue({ updated_at: 'invalid' }), 5, now), false);
  assert.equal(eligible(makeIssue({ updated_at: '2026-12-13T00:00:00Z' }), 5, now), false);
});

test('a warning must be trusted and follow the current stale-label application', () => {
  assert.equal(warningState([labeled, comment()]).warning, old);
  assert.equal(warningState([comment(), labeled]).warning, null);
  assert.equal(warningState([labeled, comment(123)]).warning, null);
  assert.equal(warningState([labeled, comment(), { event: 'unlabeled', label: label('No-Recent-Activity') }, labeled]).warning, null);
  const legacy = { ...comment(77245923), body: warningBody('author').replace('<!-- winget-stale-pr-warning -->', '') };
  assert.equal(warningState([labeled, legacy]).warning, old);
});

test('marks an eligible PR before posting its warning', async () => {
  const client = fakeClient(makeIssue());
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'marked');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path), [
    '/issues/123/labels', '/issues/123/comments',
  ]);
  assert.match(client.calls.at(-1).body.body, /<!-- winget-stale-pr-warning -->/);
});

test('does not close without a trusted warning and repairs missing warnings after five days', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled]);
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'warned');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method), ['POST']);
  const unknown = fakeClient(issue);
  assert.equal(await processPullRequest(unknown, 123, now), 'skipped');
});

test('does not close after subsequent activity even if the stale label was not reset', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const activity = { event: 'commented', actor: { id: 123 }, body: 'Author response', created_at: old };
  const client = fakeClient(issue, [labeled, comment(), activity]);
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'warned');
  assert.equal(client.calls.some(call => call.method === 'PATCH'), false);
});

test('does not close when updated_at shows activity missing from the timeline', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  const client = fakeClient(issue, [labeled, comment()]);
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'warned');
  assert.equal(client.calls.some(call => call.method === 'PATCH'), false);
});
test('closes only after the current warning and inactivity have both aged three days', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const recent = fakeClient(issue, [labeled, comment(41898282, '2026-12-16T00:00:00Z')]);
  assert.equal(await processPullRequest(recent, 123, now), 'pending');
  const ready = fakeClient(issue, [labeled, comment()]);
  assert.equal(await processPullRequest(ready, 123, now, 'close'), 'closed');
  assert.deepEqual(ready.calls.filter(call => call.method !== 'GET').map(call => call.method), ['PATCH', 'POST']);
  assert.equal(ready.calls.find(call => call.method === 'PATCH').path, '/pulls/123');
});

test('rechecks changes before marking or closing', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled, comment()], { ...issue, updated_at: '2026-12-16T23:59:59Z' });
  assert.equal(await processPullRequest(client, 123, now), 'skipped');
  assert.equal(client.calls.filter(call => call.method !== 'GET').length, 0);
});

test('collects paginated candidates before applying changes', async () => {
  let pages = 0;
  const client = createClient('token', 'owner/repo', async url => {
    const parsed = new URL(url);
    if (parsed.pathname === '/rate_limit') {
      return { ok: true, status: 200, json: async () => ({ resources: { core: { remaining: 5000 } } }) };
    }
    pages++;
    const page = parsed.searchParams.get('page');
    return {
      ok: true, status: 200,
      async json() {
        return page === '1' ? Array.from({ length: 100 }, () => makeIssue({ pull_request: undefined })) : [];
      },
    };
  });
  await run(client, now);
  assert.equal(pages, 2);
});

test('observation and mark modes log intended actions without unintended writes', async () => {
  for (const mode of ['observe', 'mark', 'close']) {
    const logs = [];
    const mark = fakeClient(makeIssue());
    assert.equal(await processPullRequest(mark, 123, now, mode, message => logs.push(message)), 'marked');
    assert.equal(mark.calls.filter(call => call.method !== 'GET').length, mode === 'observe' ? 0 : 2);
    assert.equal(logs[0], `${mode === 'observe' ? '[Dry Run] ' : ''}Marking stale PR - https://github.com/owner/repo/pull/123`);

    const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
    const close = fakeClient(issue, [labeled, comment()]);
    assert.equal(await processPullRequest(close, 123, now, mode, message => logs.push(message)), 'closed');
    assert.equal(close.calls.filter(call => call.method !== 'GET').length, mode === 'close' ? 2 : 0);
    assert.equal(logs[1], `${mode !== 'close' ? '[Dry Run] ' : ''}Closing stale PR - https://github.com/owner/repo/pull/123`);
  }
});

test('observation does not post a missing warning', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled]);
  const logs = [];
  assert.equal(await processPullRequest(client, 123, now, 'observe', message => logs.push(message)), 'warned');
  assert.equal(client.calls.filter(call => call.method !== 'GET').length, 0);
  assert.match(logs[0], /^\[Dry Run\] Warning stale PR/);
});

test('batch size is optional and rejects invalid values', () => {
  assert.equal(parseBatchSize(undefined), Infinity);
  assert.equal(parseBatchSize('20'), 20);
  for (const value of ['', '0', '-1', '1.5', '20x', '9007199254740992']) {
    assert.throws(() => parseBatchSize(value));
  }
});

test('CLI requires exactly one supported mode', () => {
  const script = fileURLToPath(new URL('./stale-pr.js', import.meta.url));
  const invoke = (...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GH_TOKEN: '', GH_REPOSITORY: '' },
  });
  for (const args of [[], ['invalid'], ['observe', 'mark']]) {
    assert.match(invoke(...args).stderr, /Usage: node stale-pr\.js <observe\|mark\|close>/);
  }
  for (const mode of ['observe', 'mark', 'close']) {
    assert.match(invoke(mode).stderr, /Missing token or invalid repository/);
  }
});

test('batch limit counts only PRs and stops pagination once selected', async () => {
  let issuePages = 0;
  const processed = [];
  const client = createClient('token', 'owner/repo', async url => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    let data;
    if (path === '/rate_limit') data = { resources: { core: { remaining: 5000 } } };
    else if (path === '/repos/owner/repo/issues') {
      issuePages++;
      const page = Number(parsed.searchParams.get('page'));
      data = page === 1 ? [
        makeIssue({ pull_request: undefined }),
        makeIssue({ number: 1 }),
      ] : [
        makeIssue({ number: 2 }),
        makeIssue({ number: 3 }),
      ];
    } else {
      const number = Number(path.split('/').at(-1));
      processed.push(number);
      data = makeIssue({ number, updated_at: '2026-12-16T00:00:00Z' });
    }
    return { ok: true, status: 200, json: async () => data };
  });
  const counts = await run(client, now, { batchSize: 2, log: () => {} });
  assert.equal(issuePages, 2);
  assert.deepEqual(processed, [1, 2]);
  assert.equal(counts.candidates, 2);
  assert.equal(counts.skipped, 2);
});

test('quota is checked after search and between batches, stopping when the next batch is unsafe', async () => {
  const issues = Array.from({ length: 20 }, (_, index) => makeIssue({ number: index + 1 }));
  const limits = [5000, 5000, 139];
  const processed = [];
  const logs = [];
  const client = {
    rateLimit: async () => limits.shift(),
    pages: async () => issues,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    request: async path => {
      const number = Number(path.split('/').at(-1));
      processed.push(number);
      return makeIssue({ number, updated_at: '2026-12-16T00:00:00Z' });
    },
  };
  await assert.rejects(run(client, now, { log: message => logs.push(message) }), /quota for next batch/);
  assert.equal(processed.length, 10);
  assert.match(logs.at(-1), /- candidates: 20/);
  assert.match(logs.at(-1), /- unprocessed: 10/);
  assert.match(logs.at(-1), /- errors: 1/);
});

test('rate limit checks account for requests and lower response headers even if the endpoint is stale', async () => {
  let issueRequests = 0;
  const client = createClient('token', 'owner/repo', async url => {
    if (new URL(url).pathname === '/rate_limit') {
      return { ok: true, status: 200, json: async () => ({ resources: { core: { remaining: 100 } } }) };
    }
    issueRequests++;
    return {
      ok: true, status: 200,
      headers: { get: () => issueRequests === 1 ? '80' : '100' },
      json: async () => ({}),
    };
  });
  assert.equal(await client.rateLimit(), 100);
  await client.request('/issues/1');
  await client.request('/issues/2');
  assert.equal(await client.rateLimit(), 79);
});

test('quota ceiling prevents processing an underfunded batch and a rate limit response stops immediately', async () => {
  const issues = Array.from({ length: 4 }, (_, index) => makeIssue({ number: index + 1 }));
  let processed = 0;
  const client = {
    rateLimit: async () => 28,
    pages: async () => issues,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    request: async () => {
      processed++;
      return makeIssue({ updated_at: '2026-12-16T00:00:00Z' });
    },
  };
  const logs = [];
  await assert.rejects(run(client, now, { log: message => logs.push(message) }), /quota for next batch/);
  assert.equal(processed, 0);
  assert.match(logs[1], /processing ceiling: 2 PRs/);

  processed = 0;
  client.rateLimit = async () => 5000;
  client.request = async () => {
    processed++;
    throw Object.assign(new Error('rate limited'), { status: 429 });
  };
  await assert.rejects(run(client, now, { log: () => {} }), /rate limited/);
  assert.equal(processed, 1);
});

test('writes the Actions summary even when quota stops a run', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stale-pr-test-'));
  const summaryPath = join(directory, 'summary');
  t.after(async () => {
    await rm(summaryPath, { force: true });
    await rmdir(directory);
  });
  const client = {
    rateLimit: async () => 0,
  };
  await assert.rejects(run(client, now, { summaryPath, log: () => {} }), /quota for candidate search/);
  const summary = await readFile(summaryPath, 'utf8');
  assert.match(summary, /## Stale pull request summary/);
  assert.match(summary, /- errors: 1/);
});

test('reports activity after a warning and never closes that PR', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const activity = { event: 'commented', actor: { id: 123 }, body: 'Response', created_at: old };
  const client = fakeClient(issue, [labeled, comment(), activity]);
  const logs = [];
  await processPullRequest(client, 123, now, 'close', message => logs.push(message));
  assert.match(logs[0], /^Activity detected since stale warning/);
  assert.equal(client.calls.some(call => call.method === 'PATCH'), false);
});

test('timeline pagination is bounded before any mutations', async () => {
  let timelinePages = 0;
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = createClient('token', 'owner/repo', async url => {
    const parsed = new URL(url);
    const data = parsed.pathname.endsWith('/timeline') ? (timelinePages++, Array(100).fill(labeled)) : issue;
    return { ok: true, status: 200, json: async () => data };
  });
  await assert.rejects(processPullRequest(client, 123, now, 'close'), /Pagination limit exceeded/);
  assert.equal(timelinePages, 10);
});

test('does not accept an invalid author for a warning', () => {
  assert.throws(() => warningBody('author\n@everyone'));
});
