import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClient } from './github-client.js';
import { loadCheckpoint, newCheckpoint, saveCheckpoint, validateCheckpoint } from './checkpoint.js';
import { discoverCheckpoint } from './discover-checkpoint.js';

const silent = () => {};
const SHA = 'a'.repeat(40);
const source = { runId: 5, attempt: 2, sha: SHA };
const response = (status, body = {}, headers = {}) => ({
  ok: status >= 200 && status < 300, status, headers: new Headers(headers), json: async () => body,
});
const client = (fetchImpl, extra = {}) => createClient('token', 'owner/repo', fetchImpl, {
  wait: async () => {}, log: silent, ...extra,
});

test('only explicit throttling retries writes and reruns the policy guard', async () => {
  let requests = 0;
  let guards = 0;
  const api = client(async () => ++requests === 1 ? response(429, {}, { 'retry-after': '1' }) : response(201));
  await api.request('/issues/1/comments', { method: 'POST', beforeRetry: async () => { guards++; } });
  assert.deepEqual([requests, guards], [2, 1]);
});

test('permissions, rejected writes, lost responses and invalid success JSON are distinguished', async () => {
  for (const [fail, ambiguous] of [
    [() => response(403), false], [() => response(422), false], [() => response(500), true],
    [() => response(409), true], [() => { throw new Error('Connection lost'); }, true],
    [() => ({ ...response(201), json: async () => { throw new Error('Bad JSON'); } }), true],
  ]) {
    let calls = 0;
    const api = client(async () => { calls++; return fail(); });
    await assert.rejects(api.request('/issues/1', { method: 'PATCH' }), error =>
      Boolean(error.ambiguousWrite) === ambiguous && Boolean(error.writeNotApplied) === !ambiguous);
    assert.equal(calls, 1);
  }
});

test('rate-limit waits honor Retry-After, reset windows, and deadlines', async () => {
  let time = 100000;
  const waits = [];
  let requests = 0;
  const api = client(async url => {
    if (url.endsWith('/rate_limit')) return response(200, { resources: { core: { remaining: 100, reset: 300 } } });
    return ++requests === 1
      ? response(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '102', 'retry-after': '3' })
      : response(200, []);
  }, { now: () => time, wait: async delay => { waits.push(delay); time += delay; } });
  await api.request('/issues');
  assert.equal(waits[0], 3000);
  const limited = client(async () => response(429, {}, { 'retry-after': '10' }), {
    now: () => 1000, deadline: 2000,
  });
  await assert.rejects(limited.request('/issues'), /deadline/);
});

test('secondary limits back off a bounded number of times without headers', async () => {
  const waits = [];
  const api = client(async () => response(403, { message: 'secondary rate limit' }), {
    wait: async delay => { waits.push(delay); },
  });
  await assert.rejects(api.request('/issues'), error => error.rateLimited);
  assert.deepEqual(waits, [60000, 120000, 240000]);
});

test('core budget uses the lowest header, ignores other resources, and refreshes reset windows', async () => {
  let time = 100000;
  const bodies = [
    response(200, { resources: { core: { remaining: 100, reset: 101 } } }),
    response(200, [], { 'x-ratelimit-remaining': '0', 'x-ratelimit-resource': 'search' }),
    response(200, [], { 'x-ratelimit-remaining': '4', 'x-ratelimit-resource': 'core', 'x-ratelimit-reset': '101' }),
    response(200, { resources: { core: { remaining: 80, reset: 101 } } }),
    response(200, { resources: { core: { remaining: 100, reset: 201 } } }),
  ];
  const api = client(async () => bodies.shift(), { now: () => time });
  await api.rateLimit();
  await api.request('/one');
  assert.equal(api.remaining(), 99);
  await api.request('/two');
  assert.equal(await api.rateLimit(), 4);
  api.setBudgetMargin(2);
  assert.throws(() => api.ensureBudget(3), error => error.quota);
  time = 102000;
  assert.equal(await api.rateLimit(), 100);
});

test('write pacing, deadlines and insufficient quota prevent unnecessary requests', async () => {
  let time = 10000;
  const waits = [];
  let requests = 0;
  const api = client(async () => { requests++; return response(204, null, { 'x-ratelimit-remaining': '0' }); }, {
    now: () => time, deadline: 20000, wait: async ms => { waits.push(ms); time += ms; },
  });
  await api.request('/a', { method: 'DELETE' });
  await assert.rejects(api.request('/a', { method: 'DELETE' }), error => error.quota && error.writeNotApplied);
  assert.equal(waits[1], 1000);
  time = 20000;
  await assert.rejects(api.request('/a'), error => error.deadline);
  assert.equal(requests, 1);
});

function envelope(total, counts) {
  let page = 0;
  let id = 0;
  return client(async () => response(200, {
    total_count: Array.isArray(total) ? total[page] : total,
    check_runs: Array.from({ length: counts[page++] ?? 0 }, () => ({ id: ++id })),
  }));
}

test('check-run envelopes paginate completely including exact-full and empty pages', async () => {
  for (const [total, counts] of [[150, [100, 50]], [100, [100]], [200, [100, 100]], [0, [0]]]) {
    assert.equal((await envelope(total, counts).pages('/c', { key: 'check_runs' })).length, total);
  }
});

test('incomplete, duplicate, inconsistent, and over-limit pages fail closed', async () => {
  for (const [total, counts, extra] of [
    [150, [100, 49]], [150, [100, 51]], [2, [1]], [1, [2]], [[150, 151], [100, 50]],
    [undefined, [0]], [-1, [0]], [1.5, [1]], [201, [100, 100], { maxPages: 2 }],
  ]) {
    await assert.rejects(envelope(total, counts).pages('/c', { key: 'check_runs', ...extra }));
  }
  const duplicate = client(async () => response(200, { total_count: 2, check_runs: [{ id: 1 }, { id: 1 }] }));
  await assert.rejects(duplicate.pages('/c', { key: 'check_runs' }), /duplicate/);
  const endless = client(async () => response(200, Array.from({ length: 100 }, () => ({}))));
  await assert.rejects(endless.pages('/timeline', { maxPages: 2 }), /limit/);
});

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cla-infrastructure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'nested', 'checkpoint.json');
}

test('mode changes retain unresolved write evidence, retries, and fairness turn', async t => {
  const path = await scratch(t);
  const state = {
    ...newCheckpoint('owner/repo', 'mark', source), phase: 1, turn: 'retry',
    cursor: { createdAt: '2026-12-01T00:00:00Z', numbers: [3] },
    retry: [{ number: 2, manual: true, pendingLabel: true, pendingWarning: '1:2', pendingClose: '1:2',
      pendingRemoval: { label: 'Needs-CLA', cycle: '7:0' } }],
  };
  await saveCheckpoint(path, state);
  for (const mode of ['observe', 'cleanup', 'close']) {
    assert.deepEqual(await loadCheckpoint(path, 'owner/repo', mode, source, silent),
      { ...state, mode, phase: 0, cursor: null });
  }
});

test('checkpoint validation rejects malformed state, missing expected files and provenance mismatches', async t => {
  const path = await scratch(t);
  const valid = newCheckpoint('owner/repo', 'mark', source);
  assert.ok(validateCheckpoint(valid, 'owner/repo', 'mark', source));
  assert.deepEqual(await loadCheckpoint(path, 'owner/repo', 'mark', null, silent), newCheckpoint('owner/repo', 'mark'));
  await assert.rejects(loadCheckpoint(path, 'owner/repo', 'mark', source, silent), { code: 'ENOENT' });
  await saveCheckpoint(path, valid);
  const saved = await readFile(path, 'utf8');
  for (const invalid of [
    { version: 2 }, { phase: 2 }, { mode: 'other' }, { policy: 'stale-pr' }, { extra: 1 },
    { cursor: { createdAt: 'bad', numbers: [1] } }, { cursor: { createdAt: '2026-01-01', numbers: [1, 1] } },
    { source: { ...source, sha: 'bad' } }, { retry: [{ number: 1, manual: false, pendingWarning: 42 }] },
    { retry: [{ number: 1, manual: true }, { number: 1, manual: true }] },
  ]) {
    assert.equal(validateCheckpoint({ ...valid, ...invalid }, 'owner/repo', 'mark', source), false);
    await assert.rejects(saveCheckpoint(path, { ...valid, ...invalid }));
  }
  assert.equal(await readFile(path, 'utf8'), saved);
  await assert.rejects(loadCheckpoint(path, 'owner/repo', 'mark', { ...source, attempt: 3 }, silent), /unverifiable/);
  await writeFile(path, '{');
  await assert.rejects(loadCheckpoint(path, 'owner/repo', 'mark', source, silent), SyntaxError);
});

function discovery({ artifact = {}, run = {}, missing = false, first = false, skipped = false } = {}) {
  const metadata = {
    id: 5, status: 'completed', path: '.github/workflows/cla-pull-requests.yml', head_branch: 'master',
    head_sha: SHA, run_attempt: 2, repository: { full_name: 'owner/repo', id: 1 },
    head_repository: { full_name: 'owner/repo', id: 1 }, ...run,
  };
  const found = {
    id: 8, name: 'cla-pr-checkpoint', expired: false, created_at: '2026-12-17T00:00:00Z',
    workflow_run: { id: 5, head_branch: 'master', head_sha: SHA, repository_id: 1, head_repository_id: 1 },
    ...artifact,
  };
  return discoverCheckpoint({
    request: async path => path.startsWith('/actions/artifacts?')
      ? { artifacts: first || missing ? [] : [found] }
      : path.includes('/workflows/') ? { workflow_runs: first ? [] : [metadata] }
        : path.includes('/jobs?') ? { jobs: [{ steps: [{ name: 'Process CLA pull requests', conclusion: skipped ? 'skipped' : 'failure' }] }] }
          : metadata,
  }, { repository: 'owner/repo', runId: 6, branch: 'master' });
}

test('artifact discovery verifies workflow, repository, branch, head, and source run', async () => {
  assert.deepEqual(await discovery(), { artifactId: 8, ...source });
  assert.equal(await discovery({ first: true }), null);
  assert.equal(await discovery({ missing: true, skipped: true }), null);
  for (const extra of [
    { artifact: { expired: true } }, { artifact: { workflow_run: null } },
    { run: { path: '.github/workflows/other.yml' } }, { run: { status: 'in_progress' } },
    { run: { head_sha: 'b'.repeat(40) } }, { run: { run_attempt: 0 } },
    { run: { head_repository: { full_name: 'fork/repo', id: 2 } } }, { missing: true },
  ]) await assert.rejects(discovery(extra), /checkpoint|reconciliation/i);
});
