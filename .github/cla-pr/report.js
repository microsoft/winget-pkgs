import { appendFile, writeFile } from 'node:fs/promises';

const OUTCOMES = {
  remove: 'Removed CLA labels', 'would-remove': 'Would remove CLA labels',
  mark: 'Marked and warned', 'would-mark': 'Would mark and warn',
  warn: 'Repaired warning', 'would-warn': 'Would repair warning',
  close: 'Closed', 'would-close': 'Would close', young: 'Younger than five days',
  waiting: 'Warning grace period', unknown: 'Unknown CLA evidence',
  blocked: 'Invalid cycle evidence', skipped: 'Out of scope', manual: 'Manual follow-up',
  deferred: 'Changed or partially applied', error: 'Error', unprocessed: 'Unprocessed',
};

function cell(value) {
  return String(value ?? '').replace(/\s+/g, ' ').slice(0, 400)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_{}\[\]()!#]/g, '\\$&').replace(/\|/g, '&#124;');
}

export function formatReport(report, repository, limit = Infinity) {
  const counts = new Map();
  for (const row of report.rows) {
    const name = OUTCOMES[row.outcome] ?? 'Error';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const graph = counts.size
    ? '```mermaid\nsankey-beta\n' +
      [...counts].map(([name, count]) => `Known PRs,${name},${count}`).join('\n') + '\n```\n'
    : '```mermaid\nflowchart LR\n  Run --> Empty["No PRs inspected"]\n```\n';
  const rows = report.rows.slice(0, limit).map(row =>
    `| [#${row.number}](https://github.com/${repository}/pull/${row.number}) | ` +
    `${cell(row.cla ?? 'not established')} | ${cell(OUTCOMES[row.outcome] ?? 'Error')} | ${cell(row.reason)} |`).join('\n');
  return `## CLA pull request summary\n\nMode: ${cell(report.mode)}; action limit: ` +
    `${report.batchSize === Infinity ? 'unlimited' : cell(report.batchSize)}; attempts: ${report.actions}.\n\n` +
    `Known PRs: ${report.rows.length}; inspected: ${report.rows.filter(row => row.outcome !== 'unprocessed').length}; ` +
    `errors: ${report.errors}; retries: ${report.retries ?? 0}; manual: ${report.manual ?? 0}.\n\n` +
    `Pass: ${report.complete ? 'complete' : 'incomplete; unseen candidates may remain'}. ` +
    `Stop reason: ${cell(report.stop || 'none')}. Checkpoint: ${cell(report.checkpoint)}.\n\n` +
    graph + '\n<details>\n<summary>Pull request determinations</summary>\n\n' +
    '| PR | CLA evidence | Determination | Reason |\n| --- | --- | --- | --- |\n' +
    rows + '\n\n</details>\n\n' +
    (report.rows.length > limit ? 'Table truncated; the full report is in the workflow log and report artifact.\n\n' : '');
}

export async function writeReport(report, {
  repository, summaryPath, reportPath, log = console.log, sentinel = process.env.REPORT_SENTINEL,
} = {}) {
  const full = formatReport(report, repository);
  log(full);
  if (reportPath) await writeFile(reportPath, full);
  if (summaryPath) {
    // Leave room below GitHub's 1 MiB per-step summary limit. Full rows stay in
    // the report artifact/log; a large backlog must not break final reporting.
    let limit = report.rows.length;
    let summary = full;
    while (Buffer.byteLength(summary) > 900000 && limit > 0) {
      limit = Math.floor(limit / 2);
      summary = formatReport(report, repository, limit);
    }
    await appendFile(summaryPath, summary);
  }
  if (sentinel) await writeFile(sentinel, 'reported\n');
}
