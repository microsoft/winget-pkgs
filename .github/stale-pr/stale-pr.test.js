import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, warningState, eligible, processPullRequest, run, warningBody } from './stale-pr.js';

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
  assert.equal(await processPullRequest(client, 123, now), 'marked');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.path), [
    '/issues/123/labels', '/issues/123/comments',
  ]);
  assert.match(client.calls.at(-1).body.body, /<!-- winget-stale-pr-warning -->/);
});

test('does not close without a trusted warning and repairs missing warnings after five days', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const client = fakeClient(issue, [labeled]);
  assert.equal(await processPullRequest(client, 123, now), 'warned');
  assert.deepEqual(client.calls.filter(call => call.method !== 'GET').map(call => call.method), ['POST']);
  const unknown = fakeClient(issue);
  assert.equal(await processPullRequest(unknown, 123, now), 'skipped');
});

test('does not close after subsequent activity even if the stale label was not reset', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const activity = { event: 'commented', actor: { id: 123 }, body: 'Author response', created_at: old };
  const client = fakeClient(issue, [labeled, comment(), activity]);
  assert.equal(await processPullRequest(client, 123, now), 'warned');
  assert.equal(client.calls.some(call => call.method === 'PATCH'), false);
});

test('does not close when updated_at shows activity missing from the timeline', async () => {
  const issue = makeIssue({
    labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')],
    updated_at: '2026-12-11T00:00:00Z',
  });
  const client = fakeClient(issue, [labeled, comment()]);
  assert.equal(await processPullRequest(client, 123, now), 'warned');
  assert.equal(client.calls.some(call => call.method === 'PATCH'), false);
});
test('closes only after the current warning and inactivity have both aged three days', async () => {
  const issue = makeIssue({ labels: [label('Needs-Author-Feedback'), label('No-Recent-Activity')] });
  const recent = fakeClient(issue, [labeled, comment(41898282, '2026-12-16T00:00:00Z')]);
  assert.equal(await processPullRequest(recent, 123, now), 'skipped');
  const ready = fakeClient(issue, [labeled, comment()]);
  assert.equal(await processPullRequest(ready, 123, now), 'closed');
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
    pages++;
    const page = new URL(url).searchParams.get('page');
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

test('does not accept an invalid author for a warning', () => {
  assert.throws(() => warningBody('author\n@everyone'));
});
