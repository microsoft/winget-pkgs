import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './cla-pr.js';
import { newCheckpoint, loadCheckpoint } from './checkpoint.js';
import { CLA, OVERDUE, DAY } from './policy.js';
import { NOW, pull, signed, check, labels, labelEvent, warning, fakeAPI, silent } from './fixtures.js';
import { formatReport, writeReport } from './report.js';

async function options(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cla-pr-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    repository: 'owner/repo', mode: 'observe', now: () => NOW, log: silent,
    checkpointPath: join(directory, 'checkpoint.json'), summaryPath: join(directory, 'summary.md'),
    ...extra,
  };
}

test('a one-action cap stops all API reads and resumes remaining equal-timestamp PRs', async t => {
  const config = await options(t, { batchSize: 1 });
  let checkpoint = newCheckpoint('owner/repo', 'observe');
  for (const expected of [1, 2, 3]) {
    const fake = fakeAPI([pull(1), pull(2), pull(3)], { pageSize: 2 });
    const report = await run(fake.api, { ...config, checkpoint });
    assert.equal(report.actions, 1);
    assert.equal(report.complete, false);
    assert.equal(report.rows.find(row => row.outcome === 'would-mark').number, expected);
    const lastPull = fake.calls.findLastIndex(call => call.path === `/pulls/${expected}`);
    assert.equal(lastPull, fake.calls.length - 1, 'no API requests after admitted PR inspection');
    assert.equal(fake.calls.filter(call => call.path.includes('check-runs')).length, 1);
    checkpoint = await loadCheckpoint(config.checkpointPath, 'owner/repo', 'observe', null, silent);
  }
});

test('initial 150 cap does not fetch another page or inspect PR 151', async t => {
  const config = await options(t, { batchSize: 150 });
  const fake = fakeAPI(Array.from({ length: 155 }, (_, index) => pull(index + 1)));
  const report = await run(fake.api, config);
  assert.equal(report.actions, 150);
  assert.equal(fake.calls.filter(call => call.method === 'PAGE').length, 2);
  assert.equal(fake.calls.filter(call => call.path.includes('check-runs')).length, 150);
  assert.equal(report.rows.filter(row => row.outcome === 'unprocessed').length, 5);
  assert.ok(!fake.calls.some(call => call.path === '/pulls/151'));
});

test('young PRs still get CLA cleanup, and non-actions do not consume the cap', async t => {
  const config = await options(t, { batchSize: 1, mode: 'cleanup' });
  const fake = fakeAPI([
    pull(1, { created_at: new Date(NOW - DAY).toISOString() }),
    pull(2, { created_at: new Date(NOW - DAY + 1).toISOString() }),
    pull(3, { created_at: new Date(NOW - DAY + 2).toISOString() }),
  ], { runs: [[1, []], [2, [check()]], [3, [signed()]]] });
  const report = await run(fake.api, config);
  assert.equal(report.actions, 1);
  assert.equal(report.rows.length, 3);
  assert.equal(report.rows.at(-1).outcome, 'remove');
  assert.ok(!fake.state.get(3).labels.some(label => label.name === CLA));
});

test('both label phases are scanned and duplicate PRs are inspected once', async t => {
  const config = await options(t);
  const fake = fakeAPI([
    pull(1, { labels: labels(CLA, OVERDUE) }),
    pull(2, { labels: labels(OVERDUE) }),
    pull(3),
  ], { runs: [[2, [signed()]]] });
  const report = await run(fake.api, config);
  assert.equal(report.complete, true);
  assert.deepEqual(report.rows.map(row => row.number), [1, 3, 2]);
  assert.equal(fake.calls.filter(call => call.path.includes('check-runs')).length, 3);
  assert.equal(report.rows.find(row => row.number === 2).outcome, 'would-remove');
});

test('checkpoint continuation retains the overdue-only phase after reaching its cap', async t => {
  const config = await options(t, { batchSize: 1 });
  let checkpoint = newCheckpoint('owner/repo', 'observe');
  const make = () => fakeAPI([pull(1, { labels: labels(OVERDUE) }), pull(2, { labels: labels(OVERDUE) })], {
    runs: [[1, [signed()]], [2, [signed()]]],
  });
  const first = await run(make().api, { ...config, checkpoint });
  assert.equal(first.rows[0].number, 1);
  checkpoint = await loadCheckpoint(config.checkpointPath, 'owner/repo', 'observe', null, silent);
  assert.equal(checkpoint.phase, 1);
  const second = await run(make().api, { ...config, checkpoint });
  assert.equal(second.rows[0].number, 2);
  assert.equal(second.rows[0].outcome, 'would-remove');
});

test('multipart cleanup and marking each use one action, including failed attempts', async t => {
  for (const mode of ['cleanup', 'mark', 'close']) {
    const config = await options(t, { mode, batchSize: 1 });
    const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) }), pull(2)], { runs: [[1, [signed()]]] });
    const report = await run(fake.api, config);
    assert.equal(report.actions, 1);
    assert.equal(fake.writes().length, 2);
  }
  const config = await options(t, { mode: 'mark', batchSize: 1 });
  const checkpoint = newCheckpoint('owner/repo', 'mark');
  const fake = fakeAPI([pull(1), pull(2)], { hook: async call => {
    if (call.method === 'POST') throw Object.assign(new Error('Rejected label'), { status: 422, writeNotApplied: true });
  } });
  await assert.rejects(run(fake.api, { ...config, checkpoint }), /inspection.*failed/);
  assert.equal(fake.writes().length, 1);
  assert.ok(!fake.calls.some(call => call.path === '/pulls/2'));
  assert.equal(checkpoint.retry[0].number, 1);
  assert.match(await readFile(config.summaryPath, 'utf8'), /attempts: 1/);
});

test('dry-run closures in cleanup and mark consume the same early-exit cap', async t => {
  for (const mode of ['observe', 'cleanup', 'mark']) {
    const config = await options(t, { mode, batchSize: 1 });
    const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) }), pull(2)], {
      events: [[1, [labelEvent(CLA, 10), labelEvent(OVERDUE, 11), warning()]]],
    });
    const report = await run(fake.api, config);
    assert.equal(report.actions, 1);
    assert.equal(report.rows[0].outcome, 'would-close');
    assert.ok(!fake.calls.some(call => call.path === '/pulls/2'));
    assert.deepEqual(fake.writes(), []);
  }
});

test('persisted retry/fresh turn prevents one failing PR from starving new work', async t => {
  const config = await options(t, { mode: 'mark', batchSize: 1 });
  let checkpoint = newCheckpoint('owner/repo', 'mark');
  const attempted = [];
  for (let iteration = 0; iteration < 4; iteration++) {
    const fake = fakeAPI([pull(1), pull(2), pull(3)], { hook: async call => {
      if (call.method === 'POST' && call.path.endsWith('/labels')) {
        attempted.push(call.number);
        if (call.number === 1) throw Object.assign(new Error('Rejected'), { writeNotApplied: true });
      }
    } });
    try { await run(fake.api, { ...config, checkpoint }); } catch { /* First PR intentionally fails. */ }
    checkpoint = await loadCheckpoint(config.checkpointPath, 'owner/repo', 'mark', null, silent);
  }
  assert.deepEqual(attempted, [1, 1, 2, 1]);
});

test('manual entries still receive checks; unknown evidence never causes a write', async t => {
  const config = await options(t, { mode: 'close' });
  const checkpoint = newCheckpoint('owner/repo', 'close');
  checkpoint.retry = [{ number: 1, manual: true, pendingWarning: '10:11' }];
  const fake = fakeAPI([pull(1, { labels: labels(CLA, OVERDUE) })], { runs: [[1, []]] });
  const report = await run(fake.api, { ...config, checkpoint });
  assert.equal(report.rows[0].outcome, 'manual');
  assert.equal(fake.calls.filter(call => call.path.includes('check-runs')).length, 1);
  assert.deepEqual(fake.writes(), []);
  assert.equal(checkpoint.retry[0].pendingWarning, '10:11');
});

test('quota stops preserve the next candidate and always produce a report', async t => {
  const config = await options(t);
  const checkpoint = newCheckpoint('owner/repo', 'observe');
  const fake = fakeAPI([pull(1), pull(2)]);
  const original = fake.api.ensureBudget;
  let checks = 0;
  fake.api.ensureBudget = (...args) => {
    if (++checks === 2) throw Object.assign(new Error('No quota'), { quota: true });
    return original(...args);
  };
  await assert.rejects(run(fake.api, { ...config, checkpoint }), /No quota/);
  assert.deepEqual(checkpoint.cursor.numbers, [1]);
  assert.equal(checkpoint.retry[0].number, 2);
  const summary = await readFile(config.summaryPath, 'utf8');
  assert.match(summary, /incomplete/);
  assert.match(summary, /No quota/);
  assert.match(summary, /```mermaid/);
});

test('a persistence failure stops before PR mutations and is not reported as success', async t => {
  const config = await options(t, { mode: 'mark' });
  const fake = fakeAPI();
  // Use an actual existing file as the parent, not an OS-dependent invalid name.
  const { writeFile } = await import('node:fs/promises');
  await writeFile(config.summaryPath, '');
  await assert.rejects(run(fake.api, { ...config, checkpointPath: join(config.summaryPath, 'child.json') }));
  assert.deepEqual(fake.writes(), []);
});

test('unsafe timestamps reset scan progress instead of stranding earlier PRs', async t => {
  const config = await options(t, { batchSize: 1 });
  const checkpoint = newCheckpoint('owner/repo', 'observe');
  const fake = fakeAPI([pull(1), pull(2)]);
  fake.api.pageIterator = async function* () {
    yield [{ number: 3, pull_request: {}, created_at: 'bad' },
      { number: 1, pull_request: {}, created_at: pull().created_at }];
  };
  await run(fake.api, { ...config, checkpoint });
  assert.equal(checkpoint.cursor, null);
});

test('reports separate real and proposed outcomes, escape text, and retain oversized tables', async t => {
  const config = await options(t);
  const report = {
    mode: 'observe', batchSize: Infinity, actions: 2, errors: 0, complete: false,
    stop: '<script>|`bad`', checkpoint: 'saved', rows: [
      { number: 1, outcome: 'would-remove', cla: 'signed', reason: '<bad>|`text`' },
      { number: 2, outcome: 'would-close', cla: 'unsigned', reason: 'ready' },
    ],
  };
  const text = formatReport(report, 'owner/repo');
  assert.match(text, /Known PRs,Would remove CLA labels,1/);
  assert.match(text, /Known PRs,Would close,1/);
  assert.ok(!text.includes('<script>'));
  assert.match(text, /&#124;/);
  report.rows = Array.from({ length: 10000 }, (_, index) => ({
    number: index + 1, outcome: 'unknown', reason: 'x'.repeat(400),
  }));
  const reportPath = join(config.checkpointPath, '..', 'full.md');
  await writeReport(report, { repository: 'owner/repo', summaryPath: config.summaryPath, reportPath, log: silent });
  assert.ok(Buffer.byteLength(await readFile(config.summaryPath)) < 1000000);
  assert.match(await readFile(config.summaryPath, 'utf8'), /truncated/);
  assert.match(await readFile(reportPath, 'utf8'), /#10000/);
});

test('empty scans retain graph and table; mutation modes require checkpoint storage', async t => {
  const config = await options(t);
  const fake = fakeAPI([]);
  await run(fake.api, config);
  const summary = await readFile(config.summaryPath, 'utf8');
  assert.match(summary, /No PRs inspected/);
  assert.match(summary, /\| PR \| CLA evidence \|/);
  await assert.rejects(run(fake.api, { ...config, mode: 'close', checkpointPath: undefined }), /durable/);
});
