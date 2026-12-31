import { appendFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from './github-client.js';

export async function discoverCheckpoint(client, { repository, runId, branch }) {
  const name = 'stale-pr-checkpoint';
  const result = await client.request(`/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100&page=1`);
  if (!Array.isArray(result.artifacts)) throw new Error('Invalid artifact listing');
  for (const artifact of result.artifacts) {
    const owner = artifact.workflow_run;
    // Artifact names alone are not sufficient: verify the producing workflow and repository.
    if (artifact.name !== name || artifact.expired || !Number.isSafeInteger(artifact.id) ||
        !owner || !Number.isSafeInteger(owner.id) || owner.id === runId ||
        owner.head_branch !== branch || !/^[a-f0-9]{40}$/i.test(owner.head_sha ?? '') ||
        !Number.isFinite(Date.parse(artifact.created_at))) continue;
    const run = await client.request(`/actions/runs/${owner.id}`);
    if (run.id !== owner.id || run.status !== 'completed' ||
        run.path !== '.github/workflows/stale-pull-requests.yml' ||
        run.head_branch !== branch || run.head_sha !== owner.head_sha ||
        run.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
        run.repository?.id !== owner.repository_id || run.head_repository?.id !== owner.head_repository_id ||
        !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) continue;
    return { artifactId: artifact.id, runId: run.id, attempt: run.run_attempt, sha: run.head_sha };
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { GH_TOKEN, GH_REPOSITORY, GITHUB_RUN_ID, GITHUB_REF_NAME, GITHUB_OUTPUT, CHECKPOINT_DIR } = process.env;
    if (!/^\d+$/.test(GITHUB_RUN_ID ?? '') || !GITHUB_OUTPUT || !CHECKPOINT_DIR || !GITHUB_REF_NAME) {
      throw new Error('Invalid checkpoint discovery configuration');
    }
    await mkdir(CHECKPOINT_DIR, { recursive: true });
    const client = createClient(GH_TOKEN, GH_REPOSITORY);
    const remaining = await client.rateLimit();
    console.log(`Core API requests remaining before checkpoint discovery: ${remaining}`);
    const result = await discoverCheckpoint(client, {
      repository: GH_REPOSITORY, runId: Number(GITHUB_RUN_ID), branch: GITHUB_REF_NAME,
    });
    if (result) {
      await appendFile(GITHUB_OUTPUT, `artifact_id=${result.artifactId}\nrun_id=${result.runId}\nattempt=${result.attempt}\nsha=${result.sha}\n`);
      console.log(`Found checkpoint from run ${result.runId}, attempt ${result.attempt}.`);
    } else console.log('No previous checkpoint found; starting a new pass.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
