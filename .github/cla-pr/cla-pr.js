import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from './github-client.js';
import { loadCheckpoint, newCheckpoint, saveCheckpoint, validateCheckpoint } from './checkpoint.js';
import {
  CLA, OVERDUE, MODES, hasLabel, classifyCLA, warningState, warningBody, validateAuthor, decideAction,
} from './policy.js';
import { writeReport } from './report.js';

const TIMELINE_PAGES = 10;
const CHECK_PAGES = 10;
const READ_RESERVE = TIMELINE_PAGES + CHECK_PAGES + 2;

function validPull(pr, number) {
  return pr?.number === number && ['open', 'closed'].includes(pr.state) &&
    /^[a-f0-9]{40}$/i.test(pr.head?.sha ?? '') && Array.isArray(pr.labels) &&
    pr.labels.every(label => typeof label?.name === 'string') &&
    typeof pr.user?.login === 'string';
}

function samePull(a, b) {
  return a.head.sha === b.head.sha && a.state === b.state &&
    a.user.login === b.user.login && a.created_at === b.created_at &&
    [CLA, OVERDUE].every(label => hasLabel(a, label) === hasLabel(b, label));
}

export async function inspectPullRequest(client, number, now = Date.now) {
  client.ensureBudget?.(READ_RESERVE, 'complete CLA inspection');
  const pr = await client.request(`/pulls/${number}`);
  if (!validPull(pr, number)) throw new Error('Invalid pull request response');
  if (pr.state !== 'open' || !hasLabel(pr, CLA) && !hasLabel(pr, OVERDUE)) {
    return { pr, evidence: { state: 'unknown', reason: 'PR closed or CLA labels absent' }, cycle: {} };
  }
  const runs = await client.pages(
    `/commits/${pr.head.sha}/check-runs?check_name=${encodeURIComponent('license/cla')}&filter=latest`,
    { key: 'check_runs', maxPages: CHECK_PAGES },
  );
  const evidence = classifyCLA(runs, pr.head.sha, now());
  let cycle = {};
  if (evidence.state !== 'unknown') {
    const events = await client.pages(`/issues/${number}/timeline`, { maxPages: TIMELINE_PAGES });
    cycle = warningState(events, pr, now());
  }
  const latest = await client.request(`/pulls/${number}`);
  if (!validPull(latest, number) || !samePull(pr, latest)) {
    return { pr, evidence: { state: 'unknown', reason: 'PR changed during CLA inspection' }, cycle: {} };
  }
  return { pr: latest, evidence, cycle };
}

function enabled(action, mode) {
  return action === 'remove' ? mode !== 'observe' :
    action === 'close' ? mode === 'close' : ['mark', 'close'].includes(mode);
}

function changed(message) {
  const error = new Error(message);
  error.changed = true;
  return error;
}

// Each admitted PR costs one action even when it needs two label removals or
// a label and comment. Every individual write still gets a fresh safety check.
export async function processPullRequest(client, number, {
  mode, now = Date.now, entry, persist, begin, log = console.log,
} = {}) {
  if (!MODES.includes(mode) || !Number.isSafeInteger(number) || number < 1) throw new Error('Invalid PR processing configuration');
  let original = await inspectPullRequest(client, number, now);
  const { pr, evidence, cycle } = original;
  const result = (outcome, reason = evidence.reason) => ({ outcome, reason, cla: evidence.state });
  const signedCleanup = decideAction(original, now()) === 'remove';

  // Reconcile durable intents before permitting another write. Absence of a
  // response is not evidence that a non-idempotent comment was rejected.
  if (entry.pendingWarning) {
    if (!cycle.uncertain && cycle.cycle === entry.pendingWarning && cycle.warning) {
      entry.warning = { ...cycle.warning, cycle: cycle.cycle };
      delete entry.pendingWarning;
      entry.manual = false;
      await persist();
    } else {
      entry.manual = true;
      await persist();
      if (!signedCleanup) return result('manual', 'Previous warning outcome unresolved; no repost or closure');
    }
  }
  if (entry.pendingRemoval) {
    if (!hasLabel(pr, entry.pendingRemoval.label)) {
      delete entry.pendingRemoval;
      entry.manual = false;
      await persist();
    } else return result('manual', 'Previous label removal outcome unresolved');
  }
  if (entry.pendingClose) {
    if (pr.state === 'closed') {
      delete entry.pendingClose;
      entry.manual = false;
      await persist();
    } else return result('manual', 'Previous closure outcome unresolved');
  }
  if (entry.warning && !entry.pendingWarning) {
    if (pr.state !== 'open' || !hasLabel(pr, CLA) || cycle.cycle && cycle.cycle !== entry.warning.cycle) {
      delete entry.warning;
      await persist();
    } else if (!signedCleanup && (cycle.uncertain || cycle.warning?.id !== entry.warning.id ||
        cycle.warning?.createdAt !== entry.warning.createdAt)) {
      return result('blocked', 'Previously confirmed warning is missing or changed; no repost or closure');
    }
  }
  if (!entry.warning && !cycle.uncertain && cycle.warning) {
    entry.warning = { ...cycle.warning, cycle: cycle.cycle };
    await persist();
  }
  // An uncertain warning must not prevent removing labels for an author whose
  // current check now proves signing. Its unresolved intent remains checkpointed.
  if (entry.manual && !signedCleanup) return result('manual', 'Manual follow-up required');
  const action = decideAction(original, now());
  if (!['remove', 'mark', 'warn', 'close'].includes(action)) {
    const reasons = {
      young: 'PR was created less than five days ago',
      waiting: 'Trusted warning is less than three days old',
      blocked: 'Incomplete or invalid label-cycle/warning evidence',
      skipped: 'PR closed, no CLA label, or unsigned overdue-only PR',
    };
    return result(action, reasons[action] ?? evidence.reason);
  }
  await begin(action);
  log(`${enabled(action, mode) ? '' : '[Dry Run] '}${action}: ${client.pullUrl(number)}`);
  if (!enabled(action, mode)) return result(`would-${action}`);

  const guard = async (expected, expectedAction) => {
    const current = await inspectPullRequest(client, number, now);
    if (!samePull(expected.pr, current.pr) ||
        current.cycle.cycle !== expected.cycle.cycle ||
        decideAction(current, now()) !== expectedAction ||
        (expectedAction === 'close' &&
          (current.cycle.warning?.id !== expected.cycle.warning?.id ||
           current.cycle.warning?.createdAt !== expected.cycle.warning?.createdAt))) {
      throw changed('PR, CLA check, or warning cycle changed before write');
    }
    return current;
  };
  const write = async (path, options, expected, expectedAction) => {
    // Reserve the entire retry guard, write, and shutdown margin before a write.
    try {
      client.ensureBudget?.(READ_RESERVE + 1, `${expectedAction} preflight`);
      await guard(expected, expectedAction);
    } catch (error) {
      error.writeNotApplied = true;
      throw error;
    }
    return client.request(path, {
      ...options,
      beforeRetry: async () => {
        client.ensureBudget?.(READ_RESERVE + 1, `${expectedAction} retry`);
        await guard(expected, expectedAction);
      },
    });
  };

  if (action === 'remove') {
    for (const label of [OVERDUE, CLA]) {
      if (!hasLabel(original.pr, label)) continue;
      entry.pendingRemoval = { label, cycle: original.cycle.cycle };
      await persist();
      try {
        await write(`/issues/${number}/labels/${encodeURIComponent(label)}`,
          { method: 'DELETE' }, original, 'remove');
      } catch (error) {
        if (error.writeNotApplied || error.changed) delete entry.pendingRemoval;
        else {
          entry.manual = true;
          // A lost successful delete can be confirmed without repeating it.
          try {
            const latest = await client.request(`/pulls/${number}`);
            if (validPull(latest, number) && !hasLabel(latest, label)) {
              delete entry.pendingRemoval;
              entry.manual = false;
            }
          } catch { /* Leave the durable intent unresolved. */ }
        }
        await persist();
        if (entry.pendingRemoval || error.writeNotApplied || error.changed) throw error;
      }
      delete entry.pendingRemoval;
      await persist();
      if (![OVERDUE, CLA].some(remaining => remaining !== label && hasLabel(original.pr, remaining))) {
        delete entry.pendingLabel;
        return result('remove');
      }
      original = await inspectPullRequest(client, number, now);
      if (original.evidence.state !== 'signed' || original.pr.state !== 'open' ||
          original.pr.head.sha !== pr.head.sha ||
          original.cycle.cycle?.split(':')[0] !== cycle.cycle.split(':')[0] ||
          hasLabel(original.pr, OVERDUE)) {
        return result('deferred', 'Cleanup partially completed; PR/check or label cycle changed');
      }
    }
    delete entry.pendingLabel;
    return result('remove');
  }

  if (action === 'mark') {
    validateAuthor(original.pr.user.login);
    entry.pendingLabel = true;
    await persist();
    await write(`/issues/${number}/labels`, {
      method: 'POST', body: { labels: [OVERDUE] },
    }, original, 'mark');
    original = await inspectPullRequest(client, number, now);
    if (decideAction(original, now()) !== 'warn' || original.pr.head.sha !== pr.head.sha) {
      return result('deferred', 'Overdue label applied; warning deferred for a fresh recheck');
    }
  }
  if (action === 'mark' || action === 'warn') {
    const body = warningBody(original.pr.user.login, original.cycle.cycle);
    // Persist before the request, including the final guard. Definite guard
    // failures/rejections clear this intent; a crashed process cannot clear it.
    entry.pendingWarning = original.cycle.cycle;
    await persist();
    try {
      await write(`/issues/${number}/comments`, { method: 'POST', body: { body } }, original, 'warn');
    } catch (error) {
      if (error.writeNotApplied || error.changed) delete entry.pendingWarning;
      else {
        entry.manual = true;
        try {
          const current = await inspectPullRequest(client, number, now);
          if (!current.cycle.uncertain && current.cycle.cycle === entry.pendingWarning && current.cycle.warning) {
            entry.warning = { ...current.cycle.warning, cycle: current.cycle.cycle };
            delete entry.pendingWarning;
            entry.manual = false;
          }
        } catch { /* Do not risk a duplicate warning when reconciliation fails. */ }
      }
      await persist();
      if (entry.pendingWarning || error.writeNotApplied || error.changed) throw error;
    }
    if (!entry.warning) {
      const confirmed = await inspectPullRequest(client, number, now);
      if (confirmed.cycle.uncertain || confirmed.cycle.cycle !== entry.pendingWarning || !confirmed.cycle.warning) {
        entry.manual = true;
        await persist();
        return result('manual', 'Posted warning could not be confirmed; no repost or closure');
      }
      entry.warning = { ...confirmed.cycle.warning, cycle: confirmed.cycle.cycle };
    }
    delete entry.pendingWarning;
    delete entry.pendingLabel;
    await persist();
    return result(action);
  }

  entry.pendingClose = original.cycle.cycle;
  await persist();
  try {
    await write(`/pulls/${number}`, { method: 'PATCH', body: { state: 'closed' } }, original, 'close');
  } catch (error) {
    if (error.writeNotApplied || error.changed) delete entry.pendingClose;
    else {
      entry.manual = true;
      try {
        const latest = await client.request(`/pulls/${number}`);
        if (validPull(latest, number) && latest.state === 'closed') {
          delete entry.pendingClose;
          entry.manual = false;
        }
      } catch { /* Keep the uncertain close for manual reconciliation. */ }
    }
    await persist();
    if (entry.pendingClose || error.writeNotApplied || error.changed) throw error;
  }
  delete entry.pendingClose;
  await persist();
  return result('close');
}

export function parseBatchSize(value) {
  if (value === undefined) return Infinity;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('WORKFLOW_BATCH_SIZE must be a positive integer or unset');
  }
  return Number(value);
}

function afterCursor(issue, cursor) {
  return !cursor || Date.parse(issue.created_at) > Date.parse(cursor.createdAt) ||
    Date.parse(issue.created_at) === Date.parse(cursor.createdAt) && !cursor.numbers.includes(issue.number);
}

function advance(checkpoint, issue) {
  if (Date.parse(checkpoint.cursor?.createdAt) === Date.parse(issue.created_at)) {
    if (!checkpoint.cursor.numbers.includes(issue.number)) checkpoint.cursor.numbers.push(issue.number);
  } else checkpoint.cursor = { createdAt: issue.created_at, numbers: [issue.number] };
}

function stoppingError(error) {
  return error.quota || error.deadline || error.rateLimited || error.checkpoint ||
    [401, 403, 429].includes(error.status);
}

export async function run(client, {
  repository, mode = 'observe', batchSize = Infinity, now = Date.now,
  checkpoint = newCheckpoint(repository, mode), checkpointPath, source = null,
  summaryPath, reportPath, outputPath, log = console.log,
} = {}) {
  const report = { mode, batchSize, actions: 0, rows: [], complete: false, stop: '', errors: 0, checkpoint: 'not saved' };
  const seen = new Set();
  const retryNumbers = checkpoint.retry.map(entry => entry.number);
  let publishedSave = false;
  const persist = async () => {
    try {
      await saveCheckpoint(checkpointPath, checkpoint);
      report.checkpoint = checkpointPath ? 'saved locally; artifact upload follows' : 'local checkpoint disabled';
      if (checkpointPath && outputPath && !publishedSave) {
        await appendFile(outputPath, 'checkpoint_saved=true\n');
        publishedSave = true;
      }
    } catch (error) {
      error.checkpoint = true;
      report.checkpoint = 'save failed';
      throw error;
    }
  };
  const inspect = async (number, retry = false) => {
    if (seen.has(number)) return;
    seen.add(number);
    let entry = checkpoint.retry.find(item => item.number === number);
    if (!entry) {
      entry = { number, manual: false };
      checkpoint.retry.push(entry);
    }
    let attempted = false;
    try {
      const determination = await processPullRequest(client, number, {
        mode, now, entry, persist, log,
        begin: async () => {
          report.actions++;
          attempted = true;
          checkpoint.turn = retry ? 'fresh' : 'retry';
          await persist();
        },
      });
      report.rows.push({ number, ...determination });
      if (!entry.manual && !entry.pendingLabel && !entry.pendingWarning && !entry.pendingRemoval && !entry.pendingClose && !entry.warning) {
        checkpoint.retry = checkpoint.retry.filter(item => item !== entry);
      }
    } catch (error) {
      report.rows.push({ number, outcome: error.changed ? 'deferred' : 'error', reason: error.message });
      if (!error.changed) report.errors++;
      log(`#${number}: ${error.message}${attempted ? ' (action attempted)' : ''}`);
      if (stoppingError(error)) throw error;
    }
    await persist();
  };
  const nextRetry = async () => {
    while (retryNumbers.length) {
      const number = retryNumbers.shift();
      if (seen.has(number)) continue;
      // Rotate even when a manual entry cannot yet be cleared.
      const entry = checkpoint.retry.find(item => item.number === number);
      if (!entry) continue;
      checkpoint.retry = [...checkpoint.retry.filter(item => item !== entry), entry];
      await inspect(number, true);
      return true;
    }
    return false;
  };
  try {
    if (!MODES.includes(mode) || batchSize !== Infinity && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
      throw new Error('Invalid mode or action limit');
    }
    if (!validateCheckpoint(checkpoint, repository, mode)) throw new Error('Invalid processing checkpoint');
    if (mode !== 'observe' && !checkpointPath) throw new Error('Mutation modes require a durable CHECKPOINT_PATH');
    checkpoint.source = source;
    await persist();
    client.setBudgetMargin?.(5);
    await client.rateLimit();
    outer: for (let phase = checkpoint.phase; phase < 2; phase++) {
      checkpoint.phase = phase;
      const label = [CLA, OVERDUE][phase];
      const resume = structuredClone(checkpoint.cursor);
      let lastTime = -Infinity;
      let anomaly = false;
      const path = `/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc`;
      for await (const items of client.pageIterator(path)) {
        for (let index = 0; index < items.length; index++) {
          const issue = items[index];
          const time = Date.parse(issue?.created_at);
          if (!Number.isFinite(time) || time < lastTime) anomaly = true;
          if (Number.isFinite(time)) lastTime = time;
          if (anomaly) checkpoint.cursor = null;
          if (!issue?.pull_request) continue;
          if (!Number.isSafeInteger(issue.number) || issue.number < 1 || !Number.isFinite(time)) {
            anomaly = true;
            checkpoint.cursor = null;
            continue;
          }
          if (!anomaly && !afterCursor(issue, resume)) continue;
          if (checkpoint.turn === 'retry') await nextRetry();
          if (report.actions < batchSize) {
            await inspect(issue.number);
            if (!anomaly) advance(checkpoint, issue);
            await persist();
          }
          if (report.actions >= batchSize) {
            report.stop = 'Action limit reached';
            for (const pending of items.slice(index)) {
              if (pending?.pull_request && !seen.has(pending.number) &&
                  !report.rows.some(row => row.number === pending.number)) {
                report.rows.push({ number: pending.number, outcome: 'unprocessed', reason: 'Action limit reached; CLA not checked' });
              }
            }
            break outer;
          }
        }
      }
      checkpoint.cursor = null;
      if (anomaly) {
        report.stop = 'Candidate ordering/metadata anomaly; phase will restart';
        break;
      }
      if (phase === 0) {
        checkpoint.phase = 1;
        await persist();
      }
    }
    if (!report.stop) {
      checkpoint.phase = 0;
      checkpoint.cursor = null;
      while (report.actions < batchSize && await nextRetry()) {}
      report.complete = report.actions < batchSize;
      if (!report.complete) report.stop = 'Action limit reached during retries';
    }
    if (report.errors) throw new Error(`${report.errors} pull request inspection(s) failed`);
  } catch (error) {
    report.stop ||= error.message;
    report.errors ||= 1;
    throw error;
  } finally {
    let saveError;
    try { await persist(); }
    catch (error) {
      saveError = error;
      report.errors++;
      report.stop ||= `Checkpoint save failed: ${error.message}`;
      log(report.stop);
    }
    report.retries = checkpoint.retry.length;
    report.manual = checkpoint.retry.filter(entry => entry.manual).length;
    await writeReport(report, { repository, summaryPath, reportPath, log });
    if (saveError) throw saveError;
  }
  return report;
}

async function main() {
  const { GH_TOKEN, GH_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SHA,
    CHECKPOINT_PATH, CHECKPOINT_RUN_ID, CHECKPOINT_RUN_ATTEMPT, CHECKPOINT_SHA,
    GITHUB_STEP_SUMMARY, REPORT_PATH, WORKFLOW_DEADLINE, WORKFLOW_BATCH_SIZE,
    GITHUB_OUTPUT } = process.env;
  const args = process.argv.slice(2);
  if (args.length !== 1 || !MODES.includes(args[0])) throw new Error('Usage: node cla-pr.js <observe|cleanup|mark|close>');
  const mode = args[0];
  const deadline = WORKFLOW_DEADLINE === undefined ? Infinity : Number(WORKFLOW_DEADLINE);
  if (deadline !== Infinity && (!Number.isSafeInteger(deadline) || deadline <= 0)) throw new Error('Invalid workflow deadline');
  const source = GITHUB_RUN_ID ? { runId: Number(GITHUB_RUN_ID), attempt: Number(GITHUB_RUN_ATTEMPT), sha: GITHUB_SHA } : null;
  const priorSource = CHECKPOINT_RUN_ID ? {
    runId: Number(CHECKPOINT_RUN_ID), attempt: Number(CHECKPOINT_RUN_ATTEMPT), sha: CHECKPOINT_SHA,
  } : null;
  const checkpoint = await loadCheckpoint(CHECKPOINT_PATH, GH_REPOSITORY, mode, priorSource);
  await run(createClient(GH_TOKEN, GH_REPOSITORY, fetch, { deadline }), {
    repository: GH_REPOSITORY, mode, batchSize: parseBatchSize(WORKFLOW_BATCH_SIZE),
    checkpoint, checkpointPath: CHECKPOINT_PATH, source,
    summaryPath: GITHUB_STEP_SUMMARY, reportPath: REPORT_PATH, outputPath: GITHUB_OUTPUT,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
