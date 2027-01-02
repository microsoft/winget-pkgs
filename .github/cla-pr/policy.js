export const CLA = 'Needs-CLA';
export const OVERDUE = 'Needs-CLA-Overdue';
export const MODES = ['observe', 'cleanup', 'mark', 'close'];
export const DAY = 24 * 60 * 60 * 1000;
export const MARKER = '<!-- winget-cla-pr-warning -->';
export const WARNING = 'This pull request cannot be merged until you sign the Microsoft Contributor License Agreement (CLA). If the CLA is not signed **within 3 days of this comment**, this pull request will be closed automatically.';
const POLICY_APP = 95686;
const ACTIONS_BOT = 41898282;

export function hasLabel(pr, name) {
  return pr.labels.some(label => label.name === name);
}

export function oldEnough(timestamp, days, now) {
  const time = Date.parse(timestamp);
  return Number.isFinite(time) && time <= now - days * DAY;
}

export function validateAuthor(login) {
  if (!/^[a-z0-9][a-z0-9-]{0,38}(?:\[bot\])?$/i.test(login ?? '')) throw new Error('Invalid PR author login');
}

export function warningBody(login, cycle) {
  validateAuthor(login);
  if (!/^[1-9]\d*:[1-9]\d*$/.test(cycle ?? '')) throw new Error('Invalid warning label cycle');
  return `Hello @${login},\n\n${WARNING}\n\n` +
    `See https://opensource.microsoft.com/cla/ for instructions.\n\n${MARKER}\n` +
    `<!-- winget-cla-pr-cycle:v1:${cycle} -->\n\n###### Template: msftbot/needsCLA`;
}

// A queued check is normally inconclusive. Only this verified policy-service
// response means the author has not agreed; it must never authorize cleanup.
export function classifyCLA(runs, sha, now = Date.now()) {
  const unknown = reason => ({ state: 'unknown', reason });
  if (!Array.isArray(runs) || !/^[a-f0-9]{40}$/i.test(sha ?? '')) return unknown('Invalid check evidence');
  const matching = runs.filter(run => run?.name === 'license/cla');
  if (!matching.length) return unknown('license/cla check missing');
  if (matching.some(run => run.app?.id !== POLICY_APP ||
      run.app?.slug !== 'microsoft-github-policy-service' || run.head_sha !== sha ||
      !Number.isSafeInteger(run.id) || run.id < 1 ||
      !Number.isFinite(Date.parse(run.started_at)) || Date.parse(run.started_at) > now)) {
    return unknown('Untrusted or malformed CLA check');
  }
  if (new Set(matching.map(run => run.id)).size !== matching.length) return unknown('Duplicate CLA check identity');
  matching.sort((a, b) => b.id - a.id);
  const latest = matching[0];
  if (matching.some(run => Date.parse(run.started_at) > Date.parse(latest.started_at))) {
    return unknown('Conflicting CLA check ordering');
  }
  if (latest.status === 'completed' && latest.conclusion === 'success' &&
      Number.isFinite(Date.parse(latest.completed_at)) &&
      Date.parse(latest.completed_at) >= Date.parse(latest.started_at) &&
      Date.parse(latest.completed_at) <= now) {
    return { state: 'signed', reason: 'Trusted current-head license/cla succeeded', checkId: latest.id };
  }
  if (latest.status === 'queued' && latest.conclusion === null && latest.completed_at === null &&
      latest.output?.title === 'Contributor License Agreement is not agreed yet.') {
    return { state: 'unsigned', reason: 'Trusted CLA check says agreement is not signed', checkId: latest.id };
  }
  return unknown(`Inconclusive CLA check: ${latest.status ?? 'missing status'}/${latest.conclusion ?? 'no conclusion'}`);
}

// Both labels define the lifecycle. A removed/reapplied CLA label invalidates
// the old warning even when the overdue label was left behind.
export function warningState(events, pr, now = Date.now()) {
  let cla = null;
  let overdue = null;
  let warning = null;
  let uncertain = false;
  let labelUncertain = false;
  let lastTime = -Infinity;
  for (const event of events) {
    const relevantLabel = [CLA, OVERDUE].includes(event.label?.name) &&
      ['labeled', 'unlabeled'].includes(event.event);
    if (relevantLabel) {
      const time = Date.parse(event.created_at);
      if (!Number.isSafeInteger(event.id) || event.id < 1 || !Number.isFinite(time) ||
          time > now || time < lastTime) labelUncertain = true;
      lastTime = time;
      const value = event.event === 'labeled' ? event : null;
      if (event.label.name === CLA) cla = value;
      else overdue = value;
      warning = null;
    } else if (event.event === 'commented' && cla && overdue) {
      const cycle = `${cla.id}:${overdue.id}`;
      const time = Date.parse(event.created_at);
      const trusted = event.actor?.id === ACTIONS_BOT && event.actor?.type === 'Bot';
      if (trusted && event.body?.includes(MARKER)) {
        const valid = event.body === warningBody(pr.user.login, cycle) &&
          Number.isSafeInteger(event.id) && event.id > 0 && Number.isFinite(time) &&
          time >= Math.max(Date.parse(cla.created_at), Date.parse(overdue.created_at)) && time <= now &&
          (!event.updated_at || event.updated_at === event.created_at);
        // An edited or malformed workflow warning is not permission to repost.
        if (!valid) uncertain = true;
        else if (!warning) warning = { id: event.id, createdAt: event.created_at };
        else uncertain = true;
      }
    }
  }
  if (!!cla !== hasLabel(pr, CLA) || !!overdue !== hasLabel(pr, OVERDUE)) labelUncertain = true;
  return { cycle: `${cla?.id ?? 0}:${overdue?.id ?? 0}`, warning, uncertain: uncertain || labelUncertain, labelUncertain };
}

export function decideAction(snapshot, now) {
  const { pr, evidence, cycle } = snapshot;
  if (pr.state !== 'open' || !hasLabel(pr, CLA) && !hasLabel(pr, OVERDUE)) return 'skipped';
  if (evidence.state === 'unknown') return 'unknown';
  if (cycle.labelUncertain) return 'blocked';
  if (evidence.state === 'signed') return 'remove';
  if (cycle.uncertain) return 'blocked';
  if (!hasLabel(pr, CLA)) return 'skipped';
  if (!Number.isFinite(Date.parse(pr.created_at)) || Date.parse(pr.created_at) > now) return 'blocked';
  if (!oldEnough(pr.created_at, 5, now)) return 'young';
  if (!hasLabel(pr, OVERDUE)) return 'mark';
  if (!cycle.warning) return 'warn';
  return oldEnough(cycle.warning.createdAt, 3, now) ? 'close' : 'waiting';
}
