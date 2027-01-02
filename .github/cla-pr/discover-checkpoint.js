import { appendFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from './github-client.js';

const NAME = 'cla-pr-checkpoint';
const WORKFLOW = '.github/workflows/cla-pull-requests.yml';

export async function discoverCheckpoint(client, { repository, runId, branch }) {
  const listing = await client.request(`/actions/artifacts?name=${NAME}&per_page=100&page=1`);
  const history = await client.request(
    `/actions/workflows/cla-pull-requests.yml/runs?branch=${encodeURIComponent(branch)}&per_page=100&page=1`,
  );
  if (!Array.isArray(listing.artifacts) || !Array.isArray(history.workflow_runs)) throw new Error('Invalid checkpoint discovery response');
  if (listing.artifacts.some(artifact => artifact.name === NAME && artifact.workflow_run?.id === runId)) {
    throw new Error('This run already has a checkpoint; reconcile its previous attempt before rerunning');
  }
  const prior = history.workflow_runs.filter(run => run.id < runId && run.head_branch === branch &&
    run.path === WORKFLOW && run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository).sort((a, b) => b.id - a.id);
  for (const metadata of prior) {
    const run = await client.request(`/actions/runs/${metadata.id}`);
    const artifact = listing.artifacts.find(item => item.name === NAME && item.workflow_run?.id === run.id);
    if (!artifact) {
      // Do not fall back past a run that could have written without uploading.
      // A clearly skipped processor is the only safe exception.
      const jobs = await client.request(`/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
      const steps = jobs.jobs?.flatMap(job => job.steps ?? []);
      if (Array.isArray(steps) && steps.some(step =>
        step.name === 'Process CLA pull requests' && step.conclusion === 'skipped') &&
        !steps.some(step => step.name === 'Process CLA pull requests' && step.conclusion !== 'skipped')) continue;
      throw new Error(`Missing checkpoint for prior run ${run.id}; manual reconciliation required`);
    }
    const owner = artifact.workflow_run;
    if (!Number.isSafeInteger(artifact.id) || artifact.id < 1 || artifact.expired !== false ||
        !Number.isFinite(Date.parse(artifact.created_at)) || run.status !== 'completed' ||
        run.path !== WORKFLOW || run.head_branch !== branch || run.head_sha !== owner.head_sha ||
        !/^[a-f0-9]{40}$/i.test(run.head_sha ?? '') || run.id !== metadata.id ||
        run.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
        !Number.isSafeInteger(owner.repository_id) || owner.repository_id < 1 ||
        !Number.isSafeInteger(owner.head_repository_id) || owner.head_repository_id < 1 ||
        run.repository?.id !== owner.repository_id || run.head_repository?.id !== owner.head_repository_id ||
        !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
      throw new Error(`Expired or unverifiable checkpoint for run ${metadata.id}`);
    }
    return { artifactId: artifact.id, runId: run.id, attempt: run.run_attempt, sha: run.head_sha };
  }
  if (listing.artifacts.length || history.workflow_runs.length === 100) {
    throw new Error('No safe checkpoint within discovery window');
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { GH_TOKEN, GH_REPOSITORY, GITHUB_RUN_ID, GITHUB_REF_NAME, GITHUB_OUTPUT, CHECKPOINT_DIR } = process.env;
    if (!/^[1-9]\d*$/.test(GITHUB_RUN_ID ?? '') || !GITHUB_OUTPUT || !CHECKPOINT_DIR || !GITHUB_REF_NAME) {
      throw new Error('Invalid checkpoint discovery configuration');
    }
    await mkdir(CHECKPOINT_DIR, { recursive: true });
    const client = createClient(GH_TOKEN, GH_REPOSITORY);
    console.log(`Core API requests remaining before checkpoint discovery: ${await client.rateLimit()}`);
    const result = await discoverCheckpoint(client, {
      repository: GH_REPOSITORY, runId: Number(GITHUB_RUN_ID), branch: GITHUB_REF_NAME,
    });
    if (result) {
      await appendFile(GITHUB_OUTPUT,
        `artifact_id=${result.artifactId}\nrun_id=${result.runId}\nattempt=${result.attempt}\nsha=${result.sha}\n`);
    } else console.log('No previous checkpoint; starting a new pass.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
