import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CLA, OVERDUE, MODES } from './policy.js';

export function newCheckpoint(repository, mode, source = null) {
  return { version: 1, policy: 'cla-pr', repository, mode, source, phase: 0, cursor: null, retry: [], turn: 'fresh' };
}

const positive = value => Number.isSafeInteger(value) && value > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const validSource = source => only(source, ['runId', 'attempt', 'sha']) && positive(source.runId) &&
  positive(source.attempt) && /^[a-f0-9]{40}$/i.test(source.sha ?? '');
const identity = value => typeof value === 'string' && /^(?:0|[1-9]\d*):(?:0|[1-9]\d*)$/.test(value);
const removal = value => only(value, ['label', 'cycle']) && [CLA, OVERDUE].includes(value.label) && identity(value.cycle);
const warning = value => only(value, ['cycle', 'id', 'createdAt']) && identity(value.cycle) &&
  positive(value.id) && typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt));
const validRetry = item =>
  only(item, ['number', 'manual', 'pendingLabel', 'pendingWarning', 'pendingRemoval', 'pendingClose', 'warning']) &&
  positive(item.number) && typeof item.manual === 'boolean' &&
  (item.pendingLabel === undefined || typeof item.pendingLabel === 'boolean') &&
  (item.pendingWarning === undefined || identity(item.pendingWarning)) &&
  (item.pendingRemoval === undefined || removal(item.pendingRemoval)) &&
  (item.pendingClose === undefined || identity(item.pendingClose)) &&
  (item.warning === undefined || warning(item.warning));
const unique = numbers => numbers.every(positive) && new Set(numbers).size === numbers.length;

export function validateCheckpoint(state, repository, mode, source = null) {
  if (!only(state, ['version', 'policy', 'repository', 'mode', 'source', 'phase', 'cursor', 'retry', 'turn']) ||
      state.version !== 1 || state.policy !== 'cla-pr' || state.repository !== repository ||
      !MODES.includes(mode) || state.mode !== mode || ![0, 1].includes(state.phase) ||
      !['fresh', 'retry'].includes(state.turn) ||
      state.source !== null && !validSource(state.source)) return false;
  if (!Array.isArray(state.retry) || !state.retry.every(validRetry) ||
      !unique(state.retry.map(item => item.number))) return false;
  const { cursor } = state;
  if (cursor !== null && (!only(cursor, ['createdAt', 'numbers']) ||
      typeof cursor.createdAt !== 'string' || !Number.isFinite(Date.parse(cursor.createdAt)) ||
      !Array.isArray(cursor.numbers) || !cursor.numbers.length || !unique(cursor.numbers))) return false;
  return source === null || validSource(source) && state.source !== null &&
    ['runId', 'attempt', 'sha'].every(key => state.source[key] === source[key]);
}

// Invalid recovery evidence must not silently become permission to repeat a write.
export async function loadCheckpoint(path, repository, mode, source = null, log = console.log) {
  if (!MODES.includes(mode)) throw new Error('Invalid checkpoint mode');
  if (!path) {
    if (source) throw new Error('Expected checkpoint has no path');
    return newCheckpoint(repository, mode);
  }
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' || source) throw error;
    log('No checkpoint found; starting a new pass.');
    return newCheckpoint(repository, mode);
  }
  const state = JSON.parse(text);
  if (!validateCheckpoint(state, repository, state?.mode, source)) {
    throw new Error('Invalid, incompatible, or unverifiable checkpoint');
  }
  if (state.mode !== mode) {
    log(`Checkpoint scan reset: mode changed from ${state.mode} to ${mode}.`);
    return { ...state, mode, phase: 0, cursor: null };
  }
  return state;
}

export async function saveCheckpoint(path, state) {
  if (!path) return;
  if (!validateCheckpoint(state, state?.repository, state?.mode)) throw new Error('Refusing to save invalid checkpoint');
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state)}\n`);
  await rename(temporary, path);
}
