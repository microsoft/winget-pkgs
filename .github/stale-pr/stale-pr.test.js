import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { newCheckpoint } from './checkpoint.js';
import { createClient } from './github-client.js';
import { activityState, decideAction, markerState, eligible, parseBatchSize, processPullRequest, run, warningBody } from './stale-pr.js';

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
const labeled = { id: 42, event: 'labeled', label: label('No-Recent-Activity'), created_at: old };
const comment = (actor = 41898282, createdAt = old) => ({
  event: 'commented',
  actor: { id: actor },
  body: warningBody('author'),
  created_at: createdAt,
});
function fakeClient(issue, events = [], finalIssue = issue) {
  const calls = [];
  let reads = 0;
  let state = finalIssue;
  let timeline = [...events];
  return {
    calls,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    async request(path, { method = 'GET', body } = {}) {
      calls.push({ path, method, body });
      if (method === 'GET') return reads++ === 0 ? issue : state;
      if (path.endsWith('/labels')) {
        state = { ...state, labels: [...state.labels, label('No-Recent-Activity')] };
        timeline.push(labeled);
      }
      if (method === 'DELETE' && path.endsWith('/labels/No-Recent-Activity')) {
        state = { ...state, labels: state.labels.filter(item => item.name !== 'No-Recent-Activity') };
        timeline.push({ event: 'unlabeled', label: label('No-Recent-Activity') });
      }
      if (path.endsWith('/comments') && method === 'POST') {
        const createdAt = new Date(now).toISOString();
        state = { ...state, updated_at: createdAt };
        timeline.push({ event: 'commented', actor: { id: 41898282, type: 'Bot' }, body: body.body, created_at: createdAt });
      }
      if (method === 'PATCH') {
        state = { ...state, state: 'closed' };
        timeline.push({ event: 'closed', actor: { id: 41898282, type: 'Bot' } });
      }
      return {};
    },
    async pages(path) {
      return path?.startsWith('/pulls/') ? [] : timeline;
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

test('markers must be trusted and belong to the current stale-label cycle', () => {
  assert.equal(markerState([labeled, comment()]).warning, old);
  assert.equal(markerState([comment(), labeled]).warning, null);
  assert.equal(markerState([labeled, comment(123)]).warning, null);
  assert.equal(markerState([labeled, comment(), { event: 'unlabeled', label: label('No-Recent-Activity') }, labeled]).warning, null);
  const legacy = { ...comment(77245923), body: warningBody('author').replace('<!-- winget-stale-pr-warning -->', '') };
  assert.equal(markerState([labeled, legacy]).warning, old);
});

test('classifies activity within the current label cycle using event-specific fields', () => {
  const updated = '2026-12-11T00:00:00Z';
  const issue = makeIssue({ updated_at: updated });
  const review = { event: 'reviewed', user: { type: 'User' }, submitted_at: updated };
  const bot = { event: 'commented', actor: { type: 'Bot' }, created_at: updated };
  assert.equal(activityState([labeled, review], [], issue).activity, 'Meaningful activity after stale label');
  assert.equal(activityState([labeled, bot], [], issue).activity, null);
  assert.equal(activityState([labeled], [{ user: { type: 'User' }, created_at: updated }], issue).activity,
    'Meaningful activity after stale label');
  assert.equal(activityState([review, labeled, bot], [], issue).activity, null);
  assert.equal(activityState([labeled], [], issue).activity, 'Unattributed update after stale label');
  assert.equal(activityState([{ ...labeled, created_at: 'bad' }], [], issue).uncertain, true);
  assert.equal(activityState([{ ...labeled, id: undefined }], [], issue).uncertain, true);
  assert.equal(activityState([labeled, { event: 'reviewed', user: { type: 'User' } }], [], makeIssue()).uncertain, true);
  assert.equal(activityState([labeled, { ...bot, actor: null }], [], issue).activity,
    'Unattributed update after stale label');
  assert.equal(activityState([labeled, { ...bot, updated_at: '2026-12-12T00:00:00Z' }], [], issue).activity,
    'Unattributed update after stale label');
  assert.equal(activityState([{ ...bot, created_at: '2026-12-01T00:00:00Z', updated_at: updated }, labeled],
    [], issue).activity, 'Unattributed update after stale label');
});

test('a later label cycle discards activity in the previous cycle', () => {
  const human = { event: 'renamed', actor: { type: 'User' }, created_at: old };
  const relabeled = { ...labeled, id: 43 };
  const removed = { event: 'unlabeled', label: label('No-Recent-Activity'), created_at: old };
  assert.equal(activityState([labeled, human, removed, relabeled], [], makeIssue()).activity, null);
});

test('activity removes the stale label only in mutation modes', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  for (const mode of ['observe', 'mark', 'close']) {
    const client = fakeClient(issue, [labeled, human]);
    const details = {};
    assert.equal(await processPullRequest(client, 123, now, mode, () => {}, details), 'removed');
    assert.equal(details.reason, 'Meaningful activity after stale label');
    assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method),
      mode === 'observe' ? [] : ['DELETE']);
  }
});

test('does not delete a newly applied stale-label cycle', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  const client = fakeClient(issue, [labeled, human]);
  let reads = 0;
  client.pages = async path => path.startsWith('/pulls/') ? [] :
    ++reads === 1 ? [labeled, human] : [{ ...labeled, id: 43 }, human];
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'skipped');
  assert.equal(client.calls.some(call => call.method === 'DELETE'), false);
});

test('reconciles an ambiguous stale-label deletion without repeating it', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  const client = fakeClient(issue, [labeled, human]);
  const request = client.request;
  client.request = async (path, options) => {
    if (options?.method === 'DELETE') {
      await request(path, options);
      throw Object.assign(new Error('connection lost'), { ambiguousWrite: true });
    }
    return request(path, options);
  };
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'removed');
  assert.equal(client.calls.filter(call => call.method === 'DELETE').length, 1);
});

test('requires manual follow-up when stale-label deletion remains ambiguous', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  const client = fakeClient(issue, [labeled, human]);
  const request = client.request;
  let deletes = 0;
  client.request = async (path, options) => {
    if (options?.method === 'DELETE') {
      deletes++;
      throw Object.assign(new Error('connection lost'), { ambiguousWrite: true });
    }
    return request(path, options);
  };
  await assert.rejects(processPullRequest(client, 123, now, 'mark'), error => error.manualFollowUp === true);
  assert.equal(deletes, 1);
});

test('a concurrent label removal makes a rejected deletion successful', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  const client = fakeClient(issue, [labeled, human]);
  const request = client.request;
  client.request = async (path, options) => {
    if (options?.method === 'DELETE') {
      await request(path, options);
      throw Object.assign(new Error('not found'), { status: 404 });
    }
    return request(path, options);
  };
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'removed');
  assert.equal(client.calls.filter(call => call.method === 'DELETE').length, 1);
});

test('insufficient removal quota prevents the delete', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  const client = fakeClient(issue, [labeled, human]);
  client.ensureBudget = () => { throw Object.assign(new Error('quota'), { quota: true }); };
  await assert.rejects(processPullRequest(client, 123, now, 'mark'), /quota/);
  assert.equal(client.calls.some(call => call.method === 'DELETE'), false);
});

test('a throttled deletion rechecks the label cycle before retrying', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  for (const reapply of [false, true]) {
    let deletes = 0;
    let time = 100000;
    const client = createClient('token', 'owner/repo', async (url, options) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/timeline')) {
        return apiResponse(200, {}, [reapply && deletes ? { ...labeled, id: 43 } : labeled, human]);
      }
      if (path.endsWith('/pulls/123/comments')) return apiResponse(200, {}, []);
      if (options.method === 'DELETE') {
        deletes++;
        return deletes === 1 ? apiResponse(429, { 'retry-after': '1' }) : apiResponse(204);
      }
      return apiResponse(200, {}, issue);
    }, { now: () => time, wait: async delay => { time += delay; }, log: () => {} });
    if (reapply) {
      await assert.rejects(processPullRequest(client, 123, now, 'mark'), /PR changed before retrying/);
      assert.equal(deletes, 1);
    } else {
      assert.equal(await processPullRequest(client, 123, now, 'mark'), 'removed');
      assert.equal(deletes, 2);
    }
  }
});

test('defers warning and cleanup when activity arrives after labeling', async () => {
  const client = fakeClient(makeIssue());
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  client.pages = async path => path.startsWith('/pulls/') ? [] : [labeled, human];
  const details = {};
  assert.equal(await processPullRequest(client, 123, now, 'mark', () => {}, details), 'skipped');
  assert.equal(details.deferRetry, true);
  assert.match(details.reason, /warning deferred/);
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path), ['/issues/123/labels']);
});

test('posts the warning after a new label despite an unattributed update', async () => {
  const client = fakeClient(makeIssue());
  const request = client.request;
  let marked = false;
  client.request = async (path, options = {}) => {
    const result = await request(path, options);
    if (path.endsWith('/labels') && options.method === 'POST') marked = true;
    if (marked && (!options.method || options.method === 'GET')) {
      return { ...result, updated_at: '2026-12-10T00:00:01Z' };
    }
    return result;
  };
  const details = {};
  assert.equal(await processPullRequest(client, 123, now, 'mark', () => {}, details), 'marked');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path),
    ['/issues/123/labels', '/issues/123/comments']);
});

test('repairs a delayed label event once despite a timestamp-only unattributed update', async () => {
  const listing = makeIssue();
  const client = fakeClient(listing);
  const request = client.request;
  const pages = client.pages;
  let marked = false;
  let warned = false;
  let hideLabel = true;
  client.rateLimit = async () => 5000;
  client.request = async (path, options = {}) => {
    const result = await request(path, options);
    if (path.endsWith('/labels') && options.method === 'POST') marked = true;
    if (path.endsWith('/comments') && options.method === 'POST') warned = true;
    if (marked && (!options.method || options.method === 'GET') && !warned) {
      return { ...result, updated_at: '2026-12-10T00:00:01Z' };
    }
    return result;
  };
  client.pages = async path => path.startsWith('/issues?') ? [listing] :
    path.startsWith('/pulls/') ? [] : hideLabel ? [] : pages(path);
  const checkpoint = newCheckpoint('owner/repo', 'mark');

  const first = await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
  assert.equal(first.skipped, 1);
  assert.deepEqual(checkpoint.retry, [{ number: 123, manual: false, pendingLabel: true }]);
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path), ['/issues/123/labels']);

  hideLabel = false;
  const second = await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
  assert.equal(second.warned, 1);
  assert.deepEqual(checkpoint.retry, []);
  await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path),
    ['/issues/123/labels', '/issues/123/comments']);
});

test('pending label repair removes the label for explicit human activity without warning', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  const activity = [
    { event: 'commented', actor: { type: 'User' }, created_at: issue.updated_at },
    { event: 'reviewed', user: { type: 'User' }, submitted_at: issue.updated_at },
    { event: 'head_ref_force_pushed', actor: { type: 'User' }, created_at: issue.updated_at },
    { event: 'labeled', actor: { type: 'User' }, label: label('Other'), created_at: issue.updated_at },
  ];
  for (const event of activity) {
    const client = fakeClient(issue, [labeled, event]);
    client.rateLimit = async () => 5000;
    const pages = client.pages;
    client.pages = async path => path.startsWith('/issues?') ? [issue] : pages(path);
    const checkpoint = newCheckpoint('owner/repo', 'mark');
    checkpoint.retry.push({ number: 123, manual: false, pendingLabel: true, pendingReview: true });
    const counts = await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
    assert.equal(counts.removed, 1, event.event);
    assert.deepEqual(checkpoint.retry, []);
    assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method), ['DELETE']);
  }
});

test('pending label repair removes the label for a human review comment', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  const client = fakeClient(issue, [labeled]);
  const pages = client.pages;
  client.pages = async path => path.startsWith('/pulls/') ?
    [{ user: { type: 'User' }, created_at: issue.updated_at }] : pages(path);
  const details = { pendingLabel: true };
  assert.equal(await processPullRequest(client, 123, now, 'mark', () => {}, details), 'removed');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method), ['DELETE']);
});

test('a trusted warning clears pending label without duplication despite timestamp lag', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:01:31Z',
  });
  const client = fakeClient(issue, [labeled, comment(41898282, '2026-12-11T00:00:00Z')]);
  client.rateLimit = async () => 5000;
  const pages = client.pages;
  client.pages = async path => path.startsWith('/issues?') ? [issue] : pages(path);
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 123, manual: false, pendingLabel: true, pendingReview: true });
  const counts = await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
  assert.equal(counts.blocked, 1);
  assert.deepEqual(checkpoint.retry, []);
  assert.equal(client.calls.some(call => call.method !== 'GET'), false);
});

test('a trusted warning clears pending label even when separate attribution evidence remains', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled, comment(), { event: 'renamed', actor: null, created_at: old }]);
  client.rateLimit = async () => 5000;
  const pages = client.pages;
  client.pages = async path => path.startsWith('/issues?') ? [issue] : pages(path);
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  checkpoint.retry.push({ number: 123, manual: false, pendingLabel: true });
  await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
  assert.deepEqual(checkpoint.retry, [{ number: 123, manual: false, pendingReview: true }]);
  assert.equal(client.calls.some(call => call.method !== 'GET'), false);
});

test('a warning with an invalid or pre-label timestamp does not clear pending-label recovery', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  for (const warningTime of ['invalid', '2026-12-09T00:00:00Z']) {
    const client = fakeClient(issue, [labeled, comment(41898282, warningTime)]);
    client.rateLimit = async () => 5000;
    const pages = client.pages;
    client.pages = async path => path.startsWith('/issues?') ? [issue] : pages(path);
    const checkpoint = newCheckpoint('owner/repo', 'mark');
    checkpoint.retry.push({ number: 123, manual: false, pendingLabel: true });
    await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
    assert.deepEqual(checkpoint.retry, [{ number: 123, manual: false, pendingLabel: true }]);
    assert.equal(client.calls.some(call => call.method !== 'GET'), false);
  }
});

test('pending warning repair fails closed on unknown or edited activity and label-cycle changes', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  const edited = { event: 'commented', actor: { type: 'User' }, created_at: '2026-12-01T00:00:00Z',
    updated_at: issue.updated_at };
  for (const events of [[labeled, { event: 'renamed', actor: null, created_at: issue.updated_at }],
    [edited, labeled]]) {
    const client = fakeClient(issue, events);
    const details = { pendingLabel: true };
    assert.equal(await processPullRequest(client, 123, now, 'mark', () => {}, details), 'skipped');
    assert.equal(details.deferReview, true);
    assert.equal(client.calls.some(call => call.method !== 'GET'), false);
  }
  const client = fakeClient(issue);
  let reads = 0;
  client.pages = async path => path.startsWith('/pulls/') ? [] :
    ++reads === 1 ? [labeled] : [{ ...labeled, id: 43 }];
  const details = { pendingLabel: true };
  assert.equal(await processPullRequest(client, 123, now, 'mark', () => {}, details), 'skipped');
  assert.equal(client.calls.some(call => call.method !== 'GET'), false);
});

test('pending warning repair does not duplicate a warning appearing during its recheck', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  const client = fakeClient(issue);
  let reads = 0;
  client.pages = async path => path.startsWith('/pulls/') ? [] :
    ++reads === 1 ? [labeled] : [labeled, comment(41898282, issue.updated_at)];
  assert.equal(await processPullRequest(client, 123, now, 'mark', () => {}, { pendingLabel: true }), 'skipped');
  assert.equal(client.calls.some(call => call.method !== 'GET'), false);
});

test('retains a deferred PR for later cleanup when activity appears after labeling', async () => {
  const client = fakeClient(makeIssue());
  const human = { event: 'commented', actor: { type: 'User' }, created_at: old };
  client.rateLimit = async () => 5000;
  client.pages = async path => path.startsWith('/issues?') ? [makeIssue()] :
    path.startsWith('/pulls/') ? [] : [labeled, human];
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  const logs = [];
  const first = await run(client, now, {
    mode: 'mark', batchSize: 1, checkpoint, log: message => logs.push(message),
  });
  assert.equal(first.skipped, 1);
  assert.deepEqual(checkpoint.retry, [{ number: 123, manual: false, pendingLabel: true }]);
  assert.match(logs.at(-1), /Label applied; warning deferred for a later recheck/);
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path), ['/issues/123/labels']);

  const second = await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
  assert.equal(second.removed, 1);
  assert.deepEqual(checkpoint.retry, []);
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method), ['POST', 'DELETE']);
});

test('does not close when the label is reapplied during the final recheck', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled, comment()]);
  let reads = 0;
  client.pages = async path => path.startsWith('/pulls/') ? [] :
    ++reads === 1 ? [labeled, comment()] : [{ ...labeled, id: 43 }, comment()];
  assert.equal(await processPullRequest(client, 123, now, 'close'), 'skipped');
  assert.equal(client.calls.some(call => call.method === 'PATCH'), false);
});

test('decides whether an inspected PR needs marking, warning, waiting, or closure', () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  assert.equal(decideAction(null, now), 'skipped');
  assert.equal(decideAction({ issue: makeIssue(), state: null }, now), 'mark');
  assert.equal(decideAction({ issue, state: markerState([]) }, now), 'skipped');
  assert.equal(decideAction({ issue, state: markerState([labeled]) }, now), 'warn');
  assert.equal(decideAction({ issue, state: markerState([labeled, comment(41898282, '2026-12-16T00:00:00Z')]) }, now), 'pending');
  assert.equal(decideAction({ issue, state: markerState([labeled, comment()]) }, now), 'close');
});

test('marks an eligible PR before posting its warning', async () => {
  const client = fakeClient(makeIssue());
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'marked');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path), [
    '/issues/123/labels', '/issues/123/comments',
  ]);
  assert.match(client.calls.at(-1).body.body, /<!-- winget-stale-pr-warning -->/);
});

test('does not close without a trusted warning and repairs missing warnings', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled]);
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'warned');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method), ['POST']);
  const unknown = fakeClient(issue);
  assert.equal(await processPullRequest(unknown, 123, now), 'skipped');
});

test('activity after labeling invalidates the cycle even after three days', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const activity = { event: 'commented', actor: { id: 123, type: 'User' }, body: 'Author response', created_at: old };
  const client = fakeClient(issue, [labeled, comment(), activity]);
  assert.equal(await processPullRequest(client, 123, now, 'observe'), 'removed');
  assert.equal(client.calls.some(call => call.method === 'PATCH'), false);
});

test('non-response timeline events do not count as meaningful activity', async () => {
  const warningTime = '2026-12-16T00:00:00Z';
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: warningTime,
  });
  const excludedEvents = [
    'committed',
    'cross-referenced',
    'deployed',
    'mentioned',
    'referenced',
    'subscribed',
    'unsubscribed',
    'user_blocked',
  ].map(event => ({
    event, actor: { type: 'User' }, created_at: '2026-12-16T00:00:02Z',
  }));
  const client = fakeClient(issue, [labeled, comment(41898282, warningTime), ...excludedEvents]);
  assert.equal(activityState(
    [labeled, comment(41898282, warningTime), ...excludedEvents], [], issue,
  ).activity, null);
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'pending');
  assert.equal(client.calls.some(call => call.method === 'DELETE'), false);

  const updated = { ...issue, updated_at: '2026-12-16T00:01:31Z' };
  const unexplained = fakeClient(updated, [labeled, comment(41898282, warningTime), ...excludedEvents]);
  const details = {};
  assert.equal(await processPullRequest(unexplained, 123, now, 'mark', () => {}, details), 'pending');
  assert.match(details.reason, /Unattributed update blocks closure/);
  assert.equal(details.deferReview, undefined);
  assert.equal(unexplained.calls.some(call => call.method !== 'GET'), false);
});

test('unattributed activity defers warning and closure without removing the label', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  for (const events of [[labeled], [labeled, comment()]]) {
    const client = fakeClient(issue, events);
    const details = {};
    assert.equal(await processPullRequest(client, 123, now, 'close', () => {}, details),
      events.length === 1 ? 'skipped' : 'blocked');
    assert.equal(details.deferRetry, undefined);
    assert.match(details.reason, /deferred for review|automatic closure blocked/);
    assert.equal(client.calls.some(call => call.method !== 'GET'), false);
  }
});

test('timestamp-only unattributed updates do not stay queued and still block closure', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  const client = fakeClient(issue, [labeled, comment()]);
  client.rateLimit = async () => 5000;
  let human = false;
  client.pages = async path => path.startsWith('/issues?') ? [issue] :
    path.startsWith('/pulls/') ? [] : [
      labeled, comment(),
      ...(human ? [{ event: 'commented', actor: { type: 'User' }, created_at: issue.updated_at }] : []),
    ];
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  const logs = [];
  const first = await run(client, now, { mode: 'mark', checkpoint, log: message => logs.push(message) });
  assert.equal(first.blocked, 1);
  assert.deepEqual(checkpoint.retry, []);
  assert.match(logs.at(-1), /Already marked,Closure blocked,1/);
  assert.match(logs.at(-1), /Unattributed update; automatic closure blocked/);
  assert.equal(client.calls.some(call => call.method !== 'GET'), false);

  const unchanged = await run(client, now, { mode: 'close', checkpoint, log: () => {} });
  assert.equal(unchanged.blocked, 1);
  assert.deepEqual(checkpoint.retry, []);
  assert.equal(client.calls.some(call => call.method !== 'GET'), false);

  human = true;
  const second = await run(client, now, { mode: 'mark', checkpoint, log: () => {} });
  assert.equal(second.removed, 1);
  assert.deepEqual(checkpoint.retry, []);
});

test('a young warning with a timestamp-only gap is pending, then blocks closure', async () => {
  const warning = '2026-12-16T00:00:00Z';
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-16T00:01:31Z',
  });
  const client = fakeClient(issue, [labeled, comment(41898282, warning)]);
  client.rateLimit = async () => 5000;
  const pages = client.pages;
  client.pages = async path => path.startsWith('/issues?') ? [issue] : pages(path);
  const checkpoint = newCheckpoint('owner/repo', 'close');
  const logs = [];
  const pending = await run(client, now, { mode: 'close', checkpoint, log: message => logs.push(message) });
  assert.equal(pending.pending, 1);
  assert.match(logs.at(-1), /Already marked,Pending,1/);
  assert.match(logs.at(-1), /Warning is less than 3 days old; Unattributed update blocks closure/);
  assert.deepEqual(checkpoint.retry, []);
  const blocked = await run(client, Date.parse('2026-12-20T00:00:00Z'),
    { mode: 'close', checkpoint, log: () => {} });
  assert.equal(blocked.blocked, 1);
  assert.equal(client.calls.some(call => call.method !== 'GET'), false);
});

test('bot events explain updates within 90 seconds, but not explicit activity', async () => {
  const warning = '2026-12-16T00:00:00Z';
  const botWarning = comment(41898282, warning);
  const timedIssue = timestamp => makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')], updated_at: timestamp,
  });
  const within = timedIssue('2026-12-16T00:01:30Z');
  const beyond = timedIssue('2026-12-16T00:01:31Z');
  assert.equal(activityState([labeled, botWarning], [], within).activity, null);
  assert.equal(activityState([labeled, botWarning], [], beyond).activity, 'Unattributed update after stale label');
  const human = { event: 'reviewed', user: { type: 'User' }, submitted_at: '2026-12-16T00:00:30Z' };
  const unknown = { event: 'renamed', actor: null, created_at: '2026-12-16T00:00:30Z' };
  assert.equal(activityState([labeled, botWarning, human], [], within).activity,
    'Meaningful activity after stale label');
  assert.equal(activityState([labeled, botWarning, unknown], [], within).activity,
    'Unattributed update after stale label');
  const botLabel = { ...labeled, actor: { type: 'Bot' } };
  assert.equal(activityState([botLabel], [], timedIssue('2026-12-10T00:01:30Z')).activity, null);
  assert.equal(activityState([{ ...labeled, actor: { type: 'User' } }], [],
    timedIssue('2026-12-10T00:01:30Z')).activity, 'Unattributed update after stale label');

  const current = timedIssue('2026-12-16T00:00:59Z');
  const client = fakeClient(current, [labeled, botWarning,
    { event: 'mentioned', actor: { type: 'User' }, created_at: '2026-12-16T00:00:02Z' },
    { event: 'subscribed', actor: { type: 'User' }, created_at: '2026-12-16T00:00:02Z' }]);
  assert.equal(await processPullRequest(client, 123, now, 'close', () => {}), 'pending');
  assert.equal(await processPullRequest(client, 123, Date.parse('2026-12-20T00:00:00Z'), 'close', () => {}), 'closed');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method), ['PATCH']);
});

test('does not remove a label if human activity becomes unattributed during recheck', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  const client = fakeClient(issue);
  const human = { event: 'commented', actor: { type: 'User' }, created_at: issue.updated_at };
  let reads = 0;
  client.pages = async path => path.startsWith('/pulls/') ? [] :
    ++reads === 1 ? [labeled, comment(), human] : [labeled, comment()];
  const details = {};
  assert.equal(await processPullRequest(client, 123, now, 'mark', () => {}, details), 'skipped');
  assert.equal(details.deferRetry, true);
  assert.equal(client.calls.some(call => call.method === 'DELETE'), false);
});

test('warning and closure rechecks defer when activity becomes unattributed', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const unknown = { event: 'renamed', actor: null, created_at: old };
  for (const [mode, events] of [['mark', [labeled]], ['close', [labeled, comment()]]]) {
    const client = fakeClient(issue);
    let reads = 0;
    client.pages = async path => path.startsWith('/pulls/') ? [] :
      ++reads === 1 ? events : [...events, unknown];
    const details = {};
    assert.equal(await processPullRequest(client, 123, now, mode, () => {}, details), 'skipped');
    assert.equal(details.deferRetry, true);
    assert.equal(client.calls.some(call => call.method !== 'GET'), false);
  }
});

test('closes only after the current warning and inactivity have both aged three days', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const recent = fakeClient(issue, [labeled, comment(41898282, '2026-12-16T00:00:00Z')]);
  assert.equal(await processPullRequest(recent, 123, now), 'pending');
  const ready = fakeClient(issue, [labeled, comment()]);
  assert.equal(await processPullRequest(ready, 123, now, 'close'), 'closed');
  assert.deepEqual(ready.calls.filter(call => call.method !== 'GET').map(call => call.method), ['PATCH']);
  assert.equal(ready.calls.find(call => call.method === 'PATCH').path, '/pulls/123');
});

test('rechecks changes before marking or closing', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled, comment()], { ...issue, updated_at: '2026-12-16T23:59:59Z' });
  const details = {};
  assert.equal(await processPullRequest(client, 123, now, 'observe', () => {}, details), 'skipped');
  assert.equal(details.reason, 'PR changed during inspection');
  assert.equal(client.calls.filter(call => call.method !== 'GET').length, 0);
});

test('reports specific exclusion and stale-label reasons', async () => {
  const cases = [
    [makeIssue({ state: 'closed' }), [], 'PR is not open'],
    [makeIssue({ pull_request: undefined }), [], 'No longer a pull request'],
    [makeIssue({ labels: [] }), [], 'Needs-Author-Feedback label missing'],
    [makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] }), [],
      'Stale-label event not found in timeline'],
  ];
  for (const [issue, events, reason] of cases) {
    const details = {};
    assert.equal(await processPullRequest(fakeClient(issue, events), 123, now, 'observe', () => {}, details), 'skipped');
    assert.equal(details.reason, reason);
  }
});

test('reports warning age when closure is pending after a bot update', async () => {
  const issue = makeIssue({
    updated_at: '2026-12-16T00:00:00Z',
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
  });
  const details = {};
  const client = fakeClient(issue, [labeled, comment(41898282, '2026-12-16T00:00:00Z')]);
  assert.equal(await processPullRequest(client, 123, now, 'observe', () => {}, details), 'pending');
  assert.equal(details.reason, 'Warning is less than 3 days old');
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
    assert.equal(close.calls.filter(call => call.method !== 'GET').length, mode === 'close' ? 1 : 0);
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

test('batch limit counts actionable PRs rather than skipped candidates', async () => {
  let issuePages = 0;
  const logs = [];
  const blocked = number => makeIssue({ number, labels: [label('Needs-Author-Feedback'), label('Blocking-Issue')] });
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    async *pageIterator() {
      issuePages++;
      yield Array.from({ length: 100 }, (_, index) => blocked(index + 1));
      issuePages++;
      yield [makeIssue({ number: 101 }), makeIssue({ number: 102 }), makeIssue({ number: 103 })];
    },
    async request(path) {
      const number = Number(path.split('/').at(-1));
      return number <= 100 ? blocked(number) : makeIssue({ number });
    },
  };
  const counts = await run(client, now, { batchSize: 2, log: message => logs.push(message) });
  assert.equal(issuePages, 2);
  assert.equal(counts.candidates, 102);
  assert.equal(counts.skipped, 100);
  assert.equal(counts.marked, 2);
  assert.match(logs.at(-1), /Candidates,Unprocessed,1/);
  assert.match(logs.at(-1), /actionable attempts: 2/);
  assert.ok(logs.at(-1).includes('| [#103](https://github.com/owner/repo/pull/103) | Unprocessed | Action limit reached |'));
});

test('recent unlabeled PRs are skipped without individual reads', async () => {
  const issue = makeIssue({ number: 1, updated_at: '2026-12-16T00:00:00Z' });
  const logs = [];
  const client = {
    rateLimit: async () => 100,
    pages: async () => [issue],
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    request: async () => { throw new Error('Unexpected read'); },
  };
  const counts = await run(client, now, { log: message => logs.push(message) });
  assert.equal(counts.skipped, 1);
  assert.ok(logs.at(-1).includes('| [#1](https://github.com/owner/repo/pull/1) | Skipped | Updated less than 5 days ago |'));
});

test('summary separates outcomes and conserves candidates in observation mode', async t => {
  const issues = Array.from({ length: 8 }, (_, index) => makeIssue({ number: index + 1 }));
  const logs = [];
  t.mock.method(console, 'error', () => {});
  const client = {
    rateLimit: async () => 5000,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    pages: async path => {
      if (path.startsWith('/issues?')) return issues;
      if (path.startsWith('/pulls/')) return [];
      if (path === '/issues/3/timeline') return [labeled, comment(41898282, '2026-12-16T00:00:00Z')];
      if (path === '/issues/4/timeline') return [labeled];
      if (path === '/issues/5/timeline') return [labeled, comment()];
      throw new Error('Unexpected timeline');
    },
    request: async path => {
      const number = Number(path.split('/').at(-1));
      if (number === 6) throw new Error('Unable to inspect PR | <failure>\nretry needed');
      return makeIssue({
        number,
        updated_at: number === 1 ? '2026-12-16T00:00:00Z' : number === 8 ? 'invalid' : old,
        labels: number === 7 ? [label('Needs-Author-Feedback'), label('Blocking-Issue')] :
          number >= 3 && number <= 5 ? [label('Needs-Author-Feedback'), label('No-Recent-Activity')] : [label('Needs-Author-Feedback')],
      });
    },
  };
  await assert.rejects(run(client, now, { log: message => logs.push(message) }), /1 pull request\(s\) failed/);
  const summary = logs.at(-1);
  for (const edge of [
    'Candidates,Not stale,1', 'Candidates,Stale,4', 'Candidates,Skipped,2', 'Candidates,Errors,1',
    'Stale,Would mark,1', 'Stale,Already marked,3', 'Already marked,Pending,1',
    'Already marked,Would warn,1', 'Already marked,Would close,1',
  ]) assert.ok(summary.includes(edge), edge);
  assert.doesNotMatch(summary, /Run-level errors:/);
  assert.ok(summary.indexOf('<details>') > summary.indexOf('```mermaid'));
  for (const row of [
    '| [#1](https://github.com/owner/repo/pull/1) | Skipped | Updated less than 5 days ago |',
    '| [#2](https://github.com/owner/repo/pull/2) | Would mark |  |',
    '| [#3](https://github.com/owner/repo/pull/3) | Pending | Warning is less than 3 days old |',
    '| [#4](https://github.com/owner/repo/pull/4) | Would warn | No trusted warning in the current stale-label cycle |',
    '| [#5](https://github.com/owner/repo/pull/5) | Would close |  |',
    '| [#6](https://github.com/owner/repo/pull/6) | Failed | Unable to inspect PR &#124; &lt;failure&gt; retry needed |',
    '| [#7](https://github.com/owner/repo/pull/7) | Skipped | Blocking-Issue label present |',
    '| [#8](https://github.com/owner/repo/pull/8) | Skipped | Invalid or missing update timestamp |',
  ]) assert.ok(summary.includes(row), row);
  assert.doesNotMatch(summary, /<failure>/);
  assert.match(summary, /<\/details>/);
});

test('summary shows actual marking and mode-specific closure outcomes', async () => {
  for (const mode of ['mark', 'close']) {
    const marked = fakeClient(makeIssue({ number: 1 }));
    const already = fakeClient(makeIssue({
      number: 2, labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    }), [labeled, comment()]);
    const select = path => path.startsWith('/issues/1') ? marked : already;
    const client = {
      rateLimit: async () => 5000,
      pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
      pages: async path => path.startsWith('/issues?') ? [makeIssue({ number: 1 }), makeIssue({ number: 2 })] :
        path.startsWith('/pulls/') ? [] : select(path).pages(path),
      request: async (path, options) => select(path).request(path, options),
    };
    const logs = [];
    await run(client, now, { mode, log: message => logs.push(message) });
    const summary = logs.at(-1);
    assert.match(summary, /Stale,Did mark,1/);
    assert.ok(summary.includes(`Already marked,${mode === 'close' ? 'Did close' : 'Would close'},1`));
    assert.ok(summary.includes('| [#1](https://github.com/owner/repo/pull/1) | Marked |  |'));
    assert.ok(summary.includes(`| [#2](https://github.com/owner/repo/pull/2) | ${mode === 'close' ? 'Closed' : 'Would close'} |  |`));
  }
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
      headers: { get: name => name === 'x-ratelimit-remaining' ? issueRequests === 1 ? '80' : '100' : null },
      json: async () => ({}),
    };
  });
  assert.equal(await client.rateLimit(), 100);
  await client.request('/issues/1');
  await client.request('/issues/2');
  assert.equal(await client.rateLimit(), 79);
});

test('a rate limit response stops processing immediately', async () => {
  const issues = Array.from({ length: 4 }, (_, index) => makeIssue({ number: index + 1 }));
  let processed = 0;
  const client = {
    rateLimit: async () => 5000,
    pages: async () => issues,
    pullUrl: number => `https://github.com/owner/repo/pull/${number}`,
    request: async () => {
      processed++;
      throw Object.assign(new Error('rate limited'), { status: 429 });
    },
  };
  const stoppedLogs = [];
  await assert.rejects(run(client, now, { log: message => stoppedLogs.push(message) }), /rate limited/);
  assert.equal(processed, 1);
  assert.match(stoppedLogs.at(-1), /Candidates,Errors,1/);
  assert.match(stoppedLogs.at(-1), /more results may remain/);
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
  assert.match(summary, /Candidates: unknown \(search incomplete\)/);
  assert.match(summary, /Run-level errors: 1/);
  assert.doesNotMatch(summary, /sankey-beta/);
});

test('recent activity after a warning prevents closure', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-16T00:00:00Z',
  });
  const activity = { event: 'commented', actor: { id: 123, type: 'User' }, body: 'Response', created_at: old };
  const client = fakeClient(issue, [labeled, comment(), activity]);
  assert.equal(await processPullRequest(client, 123, now, 'observe'), 'removed');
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

function apiResponse(status, headers = {}, body = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[name] ?? null },
    json: async () => body,
  };
}

test('rate limit responses honor Retry-After and retry the rejected request', async () => {
  let time = 100000;
  const waits = [];
  let calls = 0;
  const client = createClient('token', 'owner/repo', async () => {
    calls++;
    return calls === 1
      ? apiResponse(429, { 'retry-after': '360' }, { message: 'secondary rate limit' })
      : apiResponse(200, {}, { ok: true });
  }, { now: () => time, wait: async delay => { waits.push(delay); time += delay; }, deadline: 1000000, log: () => {} });
  assert.deepEqual(await client.request('/issues'), { ok: true });
  assert.deepEqual(waits, [360000]);
  assert.equal(calls, 2);
});

test('secondary limits without headers back off and stop after three retries', async () => {
  let time = 100000;
  const waits = [];
  let calls = 0;
  const client = createClient('token', 'owner/repo', async () => {
    calls++;
    return apiResponse(403, {}, { message: 'You have exceeded a secondary rate limit' });
  }, { now: () => time, wait: async delay => { waits.push(delay); time += delay; }, log: () => {} });
  await assert.rejects(client.request('/issues'), error => error.rateLimited === true);
  assert.deepEqual(waits, [60000, 120000, 240000]);
  assert.equal(calls, 4);
});

test('primary limits wait until reset, but long waits stop before the workflow deadline', async () => {
  let time = 100000;
  const waits = [];
  let calls = 0;
  const response = apiResponse(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '120' });
  const client = createClient('token', 'owner/repo', async url => {
    if (new URL(url).pathname === '/rate_limit') {
      return apiResponse(200, {}, { resources: { core: { remaining: 100 } } });
    }
    calls++;
    return calls === 1 ? response : apiResponse(200, {}, { ok: true });
  }, { now: () => time, wait: async delay => { waits.push(delay); time += delay; }, deadline: 150000, log: () => {} });
  await client.request('/issues');
  assert.deepEqual(waits, [21000]);
  calls = 0;
  time = 100000;
  const limited = createClient('token', 'owner/repo', async () => { calls++; return response; },
    { now: () => time, wait: async () => assert.fail('must not sleep'), deadline: 120000, log: () => {} });
  await assert.rejects(limited.request('/issues'), /exceeds workflow deadline/);
  assert.equal(calls, 1);
});

test('permission 403s and ambiguous write failures are not retried', async () => {
  let calls = 0;
  const client = createClient('token', 'owner/repo', async () => {
    calls++;
    return apiResponse(403, {}, { message: 'Resource not accessible by integration' });
  }, { wait: async () => {}, log: () => {} });
  await assert.rejects(client.request('/issues'), error => error.status === 403 && !error.rateLimited);
  assert.equal(calls, 1);
  const broken = createClient('token', 'owner/repo', async () => { calls++; throw new Error('connection lost'); },
    { wait: async () => {}, log: () => {} });
  await assert.rejects(broken.request('/issues/1/comments', { method: 'POST', body: {} }), error => error.ambiguousWrite === true);
  assert.equal(calls, 2);
});

test('a rejected write is rechecked before a rate-limit retry', async () => {
  let time = 100000;
  let calls = 0;
  let checks = 0;
  const client = createClient('token', 'owner/repo', async () => {
    calls++;
    return calls === 1 ? apiResponse(429, { 'retry-after': '1' }) : apiResponse(201, {}, {});
  }, { now: () => time, wait: async delay => { time += delay; }, log: () => {} });
  await client.request('/issues/1/comments', { method: 'POST', body: {}, beforeRetry: async () => { checks++; } });
  assert.equal(calls, 2);
  assert.equal(checks, 1);
  calls = 0;
  await assert.rejects(client.request('/issues/1/comments', {
    method: 'POST',
    body: {},
    beforeRetry: async () => { throw new Error('PR changed'); },
  }), /PR changed/);
  assert.equal(calls, 1);
});

test('a failed warning is repaired on a later run after the label changed updated_at', async () => {
  const issue = makeIssue();
  const first = fakeClient(issue);
  const original = first.request;
  first.request = async (path, options) => {
    if (path.endsWith('/comments') && options?.method === 'POST') throw new Error('comment rejected');
    return original(path, options);
  };
  await assert.rejects(processPullRequest(first, 123, now, 'mark'), /label applied but warning may be missing/);
  const recent = makeIssue({
    updated_at: '2026-12-16T23:59:00Z',
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
  });
  const second = fakeClient(recent, [{ ...labeled, created_at: recent.updated_at }]);
  assert.equal(await processPullRequest(second, 123, now, 'mark'), 'warned');
  assert.equal(second.calls.filter(call => call.method === 'POST').length, 1);
});

test('repairs a recent missing warning, including a policy-service label', async () => {
  const issue = makeIssue({
    updated_at: '2026-12-16T23:59:00Z',
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
  });
  const policyLabel = { ...labeled, created_at: issue.updated_at, actor: { id: 77245923, type: 'Bot' } };
  const client = fakeClient(issue, [policyLabel]);
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'warned');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path), ['/issues/123/comments']);
});

test('does not repair a warning after a human response', async () => {
  const issue = makeIssue({
    updated_at: '2026-12-16T23:59:00Z',
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
  });
  const reply = { event: 'commented', actor: { id: 10, type: 'User' }, body: 'Working on it', created_at: issue.updated_at };
  const client = fakeClient(issue, [labeled, reply]);
  assert.equal(await processPullRequest(client, 123, now, 'observe'), 'removed');
  assert.equal(client.calls.filter(call => call.method === 'POST').length, 0);
});

test('does not post a second warning when one appears during the recheck', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled]);
  let reads = 0;
  client.pages = async path => path.startsWith('/pulls/') ? [] : ++reads === 1 ? [labeled] : [labeled, comment()];
  const details = {};
  assert.equal(await processPullRequest(client, 123, now, 'mark', () => {}, details), 'skipped');
  assert.equal(details.reason, 'PR changed or warning already exists');
  assert.equal(client.calls.filter(call => call.method !== 'GET').length, 0);
});

test('does not duplicate a warning after an ambiguous response', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled]);
  const request = client.request;
  client.request = async (path, options) => {
    if (options?.method === 'POST') {
      client.calls.push({ path, method: options.method, body: options.body });
      throw Object.assign(new Error('connection lost'), { ambiguousWrite: true });
    }
    return request(path, options);
  };
  let pages = 0;
  client.pages = async path => path.startsWith('/pulls/') ? [] : ++pages < 3 ? [labeled] : [labeled, comment()];
  assert.equal(await processPullRequest(client, 123, now, 'mark'), 'warned');
  assert.equal(client.calls.filter(call => call.method === 'POST').length, 1);
});

test('retries a rate-limited close after rechecking state', async () => {
  let time = 100000;
  let closed = false;
  let patches = 0;
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = createClient('token', 'owner/repo', async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/pulls/123/comments')) return apiResponse(200, {}, []);
    if (path.endsWith('/timeline')) {
      return apiResponse(200, {}, [labeled, comment()]);
    }
    if (options.method === 'PATCH') {
      patches++;
      if (patches === 1) return apiResponse(429, { 'retry-after': '1' });
      closed = true;
      return apiResponse(200, {}, {});
    }
    assert.equal(options.method, 'GET');
    return apiResponse(200, {}, { ...issue, state: closed ? 'closed' : 'open' });
  }, { now: () => time, wait: async delay => { time += delay; }, log: () => {} });
  assert.equal(await processPullRequest(client, 123, now, 'close'), 'closed');
  assert.equal(patches, 2);
  assert.equal(closed, true);
});

test('does not retry a rate-limited close after intervening activity', async () => {
  let time = 100000;
  let patches = 0;
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = createClient('token', 'owner/repo', async (url, options) => {
    if (new URL(url).pathname.endsWith('/pulls/123/comments')) return apiResponse(200, {}, []);
    if (new URL(url).pathname.endsWith('/timeline')) return apiResponse(200, {}, [labeled, comment()]);
    if (options.method === 'PATCH') {
      patches++;
      return apiResponse(429, { 'retry-after': '1' });
    }
    return apiResponse(200, {}, { ...issue, updated_at: patches ? '2026-12-16T23:59:59Z' : old });
  }, { now: () => time, wait: async delay => { time += delay; }, log: () => {} });
  await assert.rejects(processPullRequest(client, 123, now, 'close'), /PR changed before retrying closure/);
  assert.equal(patches, 1);
});

test('recovers a failed close on the next run without posting a closure comment', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled, comment()]);
  const request = client.request;
  client.request = async (path, options) => {
    if (options?.method === 'PATCH') throw new Error('close failed');
    return request(path, options);
  };
  await assert.rejects(processPullRequest(client, 123, now, 'close'), /closure outcome unresolved/);
  client.request = request;
  assert.equal(await processPullRequest(client, 123, now, 'close'), 'closed');
  assert.equal(client.calls.filter(call => call.method === 'POST').length, 0);
  assert.equal(client.calls.filter(call => call.method === 'PATCH').length, 1);
});

test('recognizes a close that succeeded despite an ambiguous response', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled, comment()]);
  const request = client.request;
  client.request = async (path, options) => {
    if (options?.method === 'PATCH') {
      await request(path, options);
      throw Object.assign(new Error('connection lost'), { ambiguousWrite: true });
    }
    return request(path, options);
  };
  assert.equal(await processPullRequest(client, 123, now, 'close'), 'closed');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method), ['PATCH']);
});

test('a removed label requires five days before remarking and three days before closure', async () => {
  const recent = fakeClient(makeIssue({ updated_at: '2026-12-16T00:00:00Z' }));
  assert.equal(await processPullRequest(recent, 123, now, 'mark'), 'skipped');
  assert.equal(recent.calls.filter(call => call.method !== 'GET').length, 0);

  const freshCycle = fakeClient(makeIssue());
  assert.equal(await processPullRequest(freshCycle, 123, now, 'mark'), 'marked');
  assert.deepEqual(freshCycle.calls.filter(call => call.method !== 'GET').map(call => call.path), [
    '/issues/123/labels', '/issues/123/comments',
  ]);
  assert.equal(await processPullRequest(freshCycle, 123, now, 'close'), 'pending');
  assert.equal(await processPullRequest(freshCycle, 123, now + 3 * 24 * 60 * 60 * 1000, 'close'), 'closed');
  assert.deepEqual(freshCycle.calls.filter(call => call.method !== 'GET').map(call => call.method), [
    'POST', 'POST', 'PATCH',
  ]);
});

test('activity arriving during the final recheck prevents the close', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled, comment()]);
  const request = client.request;
  let reads = 0;
  client.request = async (path, options) => {
    if (!options?.method || options.method === 'GET') {
      reads++;
      if (reads === 3) return { ...issue, updated_at: '2026-12-16T23:59:59Z' };
    }
    return request(path, options);
  };
  const details = {};
  assert.equal(await processPullRequest(client, 123, now, 'close', () => {}, details), 'skipped');
  assert.equal(details.reason, 'PR changed or is no longer eligible for closure');
  assert.equal(client.calls.filter(call => call.method !== 'GET').length, 0);
});

test('does not close when the marker label is removed during processing', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const withoutLabel = { ...issue, labels: [label('Needs-Author-Feedback')] };
  const client = fakeClient(issue, [labeled, comment()], withoutLabel);
  assert.equal(await processPullRequest(client, 123, now, 'close'), 'skipped');
  assert.equal(client.calls.filter(call => call.method !== 'GET').length, 0);
});

test('does not accept an invalid author for a warning', () => {
  assert.throws(() => warningBody('author\n@everyone'));
});
