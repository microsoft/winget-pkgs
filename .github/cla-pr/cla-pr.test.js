import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLA, OVERDUE, DAY, MARKER, MODES, classifyCLA, warningState, warningBody, decideAction,
} from './policy.js';
import { processPullRequest, inspectPullRequest, parseBatchSize } from './cla-pr.js';
import { NOW, OLD, SHA, pull, check, signed, labels, labelEvent, warning, fakeAPI, silent } from './fixtures.js';

function process(fake, mode, extra = {}) {
  const entry = extra.entry ?? { number: 1, manual: false };
  return processPullRequest(fake.api, 1, {
    mode, now: () => NOW, entry, persist: async () => {}, begin: async () => {}, log: silent, ...extra,
  });
}

test('only the exact trusted queued state and completed success are conclusive', () => {
  assert.equal(classifyCLA([check()], SHA, NOW).state, 'unsigned');
  assert.equal(classifyCLA([signed()], SHA, NOW).state, 'signed');
  const unknown = [
    [], [check({ name: 'other' })], [check({ head_sha: 'b'.repeat(40) })],
    [check({ app: { id: 2, slug: 'microsoft-github-policy-service' } })],
    [check({ app: { id: 95686, slug: 'other' } })],
    [check({ output: { title: 'Pending' } })], [check({ status: 'in_progress' })],
    [check({ status: 'completed', conclusion: 'failure', completed_at: OLD })],
    [check({ conclusion: 'success' })], [check({ completed_at: OLD })],
    [signed({ completed_at: null })], [signed({ completed_at: 'bad' })],
    [check({ id: 0 })], [check({ started_at: 'bad' })],
    [check({ started_at: new Date(NOW + 1).toISOString() })],
    [check(), check()], [signed(), check({ id: 101, status: 'in_progress' })],
    [check({ id: 102 }), check({ id: 101, started_at: new Date(NOW - DAY).toISOString() })],
    [signed(), check({ id: 101, app: { id: 3 } })],
  ];
  for (const runs of unknown) assert.equal(classifyCLA(runs, SHA, NOW).state, 'unknown', JSON.stringify(runs));
  assert.equal(classifyCLA([signed(), check({ id: 101 })], SHA, NOW).state, 'unsigned');
  assert.equal(classifyCLA([check(), signed({ id: 101 })], SHA, NOW).state, 'signed');
});

test('warnings retain their exact body and end with the required CLA template', () => {
  assert.equal(warningBody('author', '10:11'),
    'Hello @author,\n\n' +
    'This pull request cannot be merged until you sign the Microsoft Contributor License Agreement (CLA). ' +
    'If the CLA is not signed **within 3 days of this comment**, this pull request will be closed automatically.\n\n' +
    'See https://opensource.microsoft.com/cla/ for instructions.\n\n' +
    '<!-- winget-cla-pr-warning -->\n<!-- winget-cla-pr-cycle:v1:10:11 -->\n\n' +
    '###### Template: msftbot/needsCLA');
  const pr = pull(1, { labels: labels(CLA, OVERDUE) });
  const start = [labelEvent(CLA, 10), labelEvent(OVERDUE, 11)];
  const withoutTemplate = warningBody('author', '10:11').replace('\n\n###### Template: msftbot/needsCLA', '');
  assert.equal(warningState([...start, warning('10:11', OLD, { body: withoutTemplate })], pr, NOW).uncertain, true);
});

test('warnings belong to both current label cycles and cannot be copied or edited', () => {
  const pr = pull(1, { labels: labels(CLA, OVERDUE) });
  const start = [labelEvent(CLA, 10), labelEvent(OVERDUE, 11)];
  assert.equal(warningState([...start, warning()], pr, NOW).warning.id, 12);
  assert.equal(warningState([...start, warning('10:11', OLD, { actor: { id: 2, type: 'User' } })], pr, NOW).warning, null);
  for (const event of [
    warning('10:11', OLD, { body: MARKER }),
    warning('10:11', OLD, { updated_at: new Date(NOW).toISOString() }),
    warning('10:11', 'bad'),
  ]) assert.equal(warningState([...start, event], pr, NOW).uncertain, true);
  const reapplied = [...start, warning(), labelEvent(CLA, 20, OLD, 'unlabeled'), labelEvent(CLA, 21)];
  assert.equal(warningState(reapplied, pr, NOW).warning, null);
  assert.equal(warningState(reapplied, pr, NOW).cycle, '21:11');
  assert.equal(warningState([labelEvent(CLA, 10)], pr, NOW).uncertain, true);
});

test('all modes enforce cleanup, marking, and closure permissions', async () => {
  for (const mode of MODES) {
    const cleanup = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE, 'Other') })], { runs: [[1, [signed()]]] });
    assert.equal((await process(cleanup, mode)).outcome, mode === 'observe' ? 'would-remove' : 'remove');
    assert.deepEqual(cleanup.writes().map(call => decodeURIComponent(call.path)), mode === 'observe' ? [] :
      ['/issues/1/labels/Needs-CLA-Overdue', '/issues/1/labels/Needs-CLA']);
    if (mode !== 'observe') assert.deepEqual(cleanup.state.get(1).labels, labels('Other'));

    const marking = fakeAPI();
    assert.equal((await process(marking, mode)).outcome, ['mark', 'close'].includes(mode) ? 'mark' : 'would-mark');
    assert.deepEqual(marking.writes().map(call => call.path), ['mark', 'close'].includes(mode) ?
      ['/issues/1/labels', '/issues/1/comments'] : []);

    const closing = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
      events: [[1, [labelEvent(CLA, 10), labelEvent(OVERDUE, 11), warning()]]],
    });
    assert.equal((await process(closing, mode)).outcome, mode === 'close' ? 'close' : 'would-close');
    assert.deepEqual(closing.writes().map(call => call.method), mode === 'close' ? ['PATCH'] : []);
  }
});

test('creation age and trusted comment time have exact elapsed-day boundaries', async () => {
  for (const [offset, expected] of [[1, 'young'], [0, 'would-mark'], [-1, 'would-mark']]) {
    const fake = fakeAPI([pull(1, { created_at: new Date(NOW - 5 * DAY + offset).toISOString() })]);
    assert.equal((await process(fake, 'observe')).outcome, expected);
    assert.ok(fake.calls.some(call => call.path.includes('check-runs')), 'young PRs still need CLA checks');
  }
  for (const [offset, expected] of [[1, 'waiting'], [0, 'would-close'], [-1, 'would-close']]) {
    const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
      events: [[1, [labelEvent(CLA, 10), labelEvent(OVERDUE, 11),
        warning('10:11', new Date(NOW - 3 * DAY + offset).toISOString()),
        { event: 'commented', actor: { id: 77245923, type: 'Bot' }, body: 'Please sign the CLA', created_at: new Date(NOW).toISOString() },
        { event: 'commented', actor: { id: 2, type: 'User' }, body: 'Working on this', created_at: new Date(NOW).toISOString() },
        { event: 'reopened', created_at: new Date(NOW).toISOString() }]]],
    });
    assert.equal((await process(fake, 'observe')).outcome, expected);
  }
});

test('unknown, missing, and failed checks permit no mutation in any mode', async () => {
  for (const mode of MODES) {
    for (const runs of [[], [check({ status: 'in_progress' })], [check({ status: 'completed', conclusion: 'failure' })]]) {
      const fake = fakeAPI([pull()], { runs: [[1, runs]] });
      assert.equal((await process(fake, mode)).outcome, 'unknown');
      assert.deepEqual(fake.writes(), []);
    }
  }
});

test('Blocking-Issue does not exempt unsigned PRs; overdue-only PRs only permit signed cleanup', async () => {
  const blocked = fakeAPI([pull(1, { labels: labels(CLA, 'Blocking-Issue') })]);
  assert.equal((await process(blocked, 'mark')).outcome, 'mark');
  const orphan = fakeAPI([pull(1, { labels: labels(OVERDUE) })]);
  assert.equal((await process(orphan, 'close')).outcome, 'skipped');
  orphan.checks.set(1, [signed()]);
  assert.equal((await process(orphan, 'cleanup')).outcome, 'remove');
});

test('missing warning is repaired without closing or another overdue label', async () => {
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })]);
  assert.equal((await process(fake, 'close')).outcome, 'warn');
  assert.deepEqual(fake.writes().map(call => call.path), ['/issues/1/comments']);
  assert.equal((await process(fake, 'close')).outcome, 'waiting');
});

test('a concurrent head change, signing, or unknown result blocks the final write', async () => {
  for (const change of ['head', 'signed', 'unknown', 'closed', 'label']) {
    let checksRead = 0;
    const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
      events: [[1, [labelEvent(CLA, 10), labelEvent(OVERDUE, 11), warning()]]],
      hook: async (call, { state, checks }) => {
        if (call.path.includes('check-runs') && ++checksRead === 2) {
          if (change === 'head') state.get(1).head.sha = 'b'.repeat(40);
          if (change === 'signed') checks.set(1, [signed()]);
          if (change === 'unknown') checks.set(1, []);
          if (change === 'closed') state.get(1).state = 'closed';
          if (change === 'label') state.get(1).labels = labels(CLA);
        }
      },
    });
    await assert.rejects(process(fake, 'close'), /changed/);
    assert.deepEqual(fake.writes(), [], change);
  }
});

test('a new label cycle during the closure guard prevents closing', async () => {
  let timelines = 0;
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
    events: [[1, [labelEvent(CLA, 10), labelEvent(OVERDUE, 11), warning()]]],
    hook: async (call, context) => {
      if (call.path.endsWith('/timeline') && ++timelines === 2) {
        context.timelines.get(1).push(labelEvent(OVERDUE, 20, OLD, 'unlabeled'), labelEvent(OVERDUE, 21));
      }
    },
  });
  await assert.rejects(process(fake, 'close'), /changed/);
  assert.deepEqual(fake.writes(), []);
});

test('throttled writes recheck the CLA rather than replay after signing', async () => {
  const fake = fakeAPI();
  const request = fake.api.request.bind(fake.api);
  fake.api.request = async (path, options = {}) => {
    if (options.method === 'POST') {
      fake.checks.set(1, [signed()]);
      await options.beforeRetry();
      assert.fail('Changed evidence must prevent retry');
    }
    return request(path, options);
  };
  await assert.rejects(process(fake, 'mark'), /changed/);
  assert.deepEqual(fake.writes(), []);
});

test('lost warning response is reconciled, never duplicated', async () => {
  const entry = { number: 1, manual: false };
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
    hook: async call => {
      if (call.method === 'APPLIED' && call.path.endsWith('/comments')) throw Object.assign(new Error('Lost response'), { ambiguousWrite: true });
    },
  });
  assert.equal((await process(fake, 'mark', { entry })).outcome, 'warn');
  assert.equal(entry.pendingWarning, undefined);
  assert.equal((await process(fake, 'mark', { entry })).outcome, 'waiting');
  assert.equal(fake.writes().length, 1);
});

test('uncertain warning without confirmation is kept across later observations', async () => {
  const entry = { number: 1, manual: false };
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
    hook: async call => {
      if (call.method === 'POST') throw Object.assign(new Error('Lost response'), { ambiguousWrite: true });
    },
  });
  await assert.rejects(process(fake, 'mark', { entry }), /Lost response/);
  assert.equal(entry.pendingWarning, '10:11');
  assert.equal(entry.manual, true);
  assert.equal((await process(fake, 'observe', { entry })).outcome, 'manual');
  assert.equal(entry.pendingWarning, '10:11');
  assert.equal(fake.writes().length, 1);
});

test('signing permits cleanup even when an earlier warning outcome remains unresolved', async () => {
  const entry = { number: 1, manual: true, pendingWarning: '10:11' };
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], { runs: [[1, [signed()]]] });
  assert.equal((await process(fake, 'cleanup', { entry })).outcome, 'remove');
  assert.deepEqual(fake.state.get(1).labels, []);
  assert.equal(entry.pendingWarning, '10:11', 'cleanup must not falsely resolve the uncertain comment');
  assert.ok(fake.writes().every(call => call.method === 'DELETE'));
});

test('a reapplied label during multipart signed cleanup is not deleted', async () => {
  let deleted = false;
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
    runs: [[1, [signed()]]],
    hook: async (call, context) => {
      if (call.method === 'APPLIED' && !deleted) {
        deleted = true;
        context.state.get(1).labels.push({ name: OVERDUE });
        context.timelines.get(1).push(labelEvent(OVERDUE, 2000, new Date(NOW).toISOString()));
      }
    },
  });
  assert.equal((await process(fake, 'cleanup')).outcome, 'deferred');
  assert.equal(fake.writes().length, 1);
  assert.ok(fake.state.get(1).labels.some(label => label.name === CLA));
});

test('a definite warning rejection clears its intent and permits later repair', async () => {
  let rejected = false;
  const entry = { number: 1, manual: false };
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
    hook: async call => {
      if (call.method === 'POST' && !rejected) {
        rejected = true;
        throw Object.assign(new Error('Rejected'), { writeNotApplied: true });
      }
    },
  });

  await assert.rejects(process(fake, 'mark', { entry }), /Rejected/);
  assert.equal(entry.pendingWarning, undefined);
  assert.equal((await process(fake, 'mark', { entry })).outcome, 'warn');
});

test('deleting a confirmed warning never permits another comment in the same cycle', async () => {
  const entry = { number: 1, manual: false };
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })]);
  assert.equal((await process(fake, 'mark', { entry })).outcome, 'warn');
  assert.ok(entry.warning);
  fake.timelines.set(1, fake.timelines.get(1).filter(event => event.event !== 'commented'));
  assert.equal((await process(fake, 'close', { entry })).outcome, 'blocked');
  assert.equal(fake.writes().length, 1);
});

test('a label applied before quota exhaustion remains repairable despite bot activity', async () => {
  const entry = { number: 1, manual: false };
  let stop = true;
  const fake = fakeAPI([pull()], { hook: async call => {
    if (call.method === 'APPLIED' && call.path.endsWith('/labels') && stop) throw Object.assign(new Error('Deadline'), { deadline: true });
  } });
  await assert.rejects(process(fake, 'mark', { entry }), /Deadline/);
  assert.equal(entry.pendingLabel, true);
  stop = false;
  assert.equal((await process(fake, 'mark', { entry })).outcome, 'warn');
  assert.equal(entry.pendingLabel, undefined);
  assert.deepEqual(fake.writes().map(call => call.path), ['/issues/1/labels', '/issues/1/comments']);
});

test('uncertain label deletion and close are reconciled without repeating the write', async () => {
  for (const action of ['DELETE', 'PATCH']) {
    const entry = { number: 1, manual: false };
    const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], {
      runs: [[1, action === 'DELETE' ? [signed()] : [check()]]],
      events: [[1, [labelEvent(CLA, 10), labelEvent(OVERDUE, 11), warning()]]],
      hook: async call => {
        if (call.method === 'APPLIED') throw Object.assign(new Error('Lost response'), { ambiguousWrite: true });
      },
    });
    assert.equal((await process(fake, 'close', { entry })).outcome, action === 'DELETE' ? 'remove' : 'close');
    assert.equal(entry.manual, false);
    assert.equal(entry.pendingRemoval, undefined);
    assert.equal(entry.pendingClose, undefined);
  }
});

test('durable warning intent is present before posting and persistence failure prevents the write', async () => {
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })]);
  const entry = { number: 1, manual: false };
  await assert.rejects(process(fake, 'mark', { entry, persist: async () => {
    if (entry.pendingWarning) throw new Error('Disk unavailable');
  } }), /Disk unavailable/);
  assert.deepEqual(fake.writes(), []);
});

test('invalid author, timestamps, pagination failure, and mode fail safely', async () => {
  assert.throws(() => warningBody('bad/user', '10:11'));
  assert.throws(() => warningBody('author', '0:11'));
  assert.equal(decideAction({
    pr: pull(1, { created_at: 'bad' }), evidence: { state: 'unsigned' }, cycle: {},
  }, NOW), 'blocked');
  const fake = fakeAPI();
  fake.api.pages = async () => { throw new Error('Pagination incomplete'); };
  await assert.rejects(inspectPullRequest(fake.api, 1, () => NOW), /Pagination/);
  await assert.rejects(process(fake, 'invalid'), /configuration/);
  assert.deepEqual(fake.writes(), []);
  assert.equal(parseBatchSize(undefined), Infinity);
  assert.equal(parseBatchSize('150'), 150);
  for (const value of ['', '0', '-1', '1.5', 'Infinity', ' 1', '9007199254740992']) {
    assert.throws(() => parseBatchSize(value));
  }
});
