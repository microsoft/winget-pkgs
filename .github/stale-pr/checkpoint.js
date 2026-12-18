import { readFile, rename, writeFile } from 'node:fs/promises';

// The mode belongs to the checkpoint; manual follow-up survives mode changes.
export function newCheckpoint(repository, mode, source = null) {
  return { version: 2, repository, mode, source, cursor: null, retry: [], manual: [], turn: 'fresh' };
}

function validNumber(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function validateCheckpoint(state, repository, mode, source) {
  if (!state || state.version !== 2 || state.repository !== repository ||
      !['observe', 'mark', 'close'].includes(state.mode) || state.mode !== mode ||
      !['fresh', 'retry'].includes(state.turn) || !Array.isArray(state.retry) ||
      state.retry.some(item => !item || !validNumber(item.number) || typeof item.manual !== 'boolean' ||
        item.pendingLabel !== undefined && typeof item.pendingLabel !== 'boolean' ||
        item.pendingReview !== undefined && typeof item.pendingReview !== 'boolean' ||
        item.pendingWarning !== undefined && !validNumber(item.pendingWarning)) ||
      new Set(state.retry.map(item => item.number)).size !== state.retry.length ||
      !Array.isArray(state.manual) || state.manual.some(number => !validNumber(number)) ||
      new Set(state.manual).size !== state.manual.length) return false;
  if (state.cursor !== null && (!state.cursor || !Number.isFinite(Date.parse(state.cursor.updatedAt)) ||
      !Array.isArray(state.cursor.numbers) || state.cursor.numbers.some(number => !validNumber(number)) ||
      new Set(state.cursor.numbers).size !== state.cursor.numbers.length)) return false;
  if (source && (!state.source || state.source.runId !== source.runId ||
      state.source.attempt !== source.attempt || state.source.sha !== source.sha)) return false;
  return true;
}

export async function loadCheckpoint(path, repository, mode, source, log = console.log) {
  if (!path) return newCheckpoint(repository, mode);
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (!validateCheckpoint(state, repository, state?.mode, source)) throw new SyntaxError('invalid or incompatible checkpoint');
    if (state.mode !== mode) {
      log(`Checkpoint reset: mode changed from ${state.mode} to ${mode}.`);
      // Preserve unresolved labels and reviews without replaying writes after changing modes.
      const manual = [...new Set([...state.manual,
        ...state.retry.filter(item => item.pendingLabel || item.pendingReview || item.pendingWarning).map(item => item.number)])];
      return { ...newCheckpoint(repository, mode), manual };
    }
    log('Checkpoint restored.');
    return state;
  } catch (error) {
    // Missing or malformed state permits a restart; I/O failures must remain visible.
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    log(`Checkpoint reset: ${error.code === 'ENOENT' ? 'not found' : error.message}.`);
    return newCheckpoint(repository, mode);
  }
}

export async function saveCheckpoint(path, state) {
  if (!path) return;
  // Keep the previous complete checkpoint if serialization or writing fails.
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state)}\n`);
  await rename(temporary, path);
}
