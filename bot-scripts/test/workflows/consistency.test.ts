import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

test('the triage template restores the feedback file under the path the nightly build saves', () => {
  const build = read('../../../.github/workflows/build-index.yml');
  const template = read('../../../.github/workflows/triage.md');
  const saved = /actions\/cache\/save[\s\S]*?path: (\S*feedback\S*)/.exec(build)?.[1];
  const restored = /actions\/cache\/restore[\s\S]*?path: (\S*feedback\S*)/.exec(template)?.[1];
  const passed = /--feedback (\S+)/.exec(template)?.[1];
  assert.ok(saved, 'build saves a feedback path');
  assert.equal(restored, saved);
  assert.equal(passed, saved);
  const savedKey = /key: \$\{\{ inputs\.slug \}\}-feedback-v(\d+)-/.exec(build)?.[1];
  const restoredKey = /\$\{\{ steps\.config\.outputs\.slug \}\}-feedback-v(\d+)-\n/.exec(template)?.[1];
  assert.equal(restoredKey, savedKey);
});

test('the reusable workflows check this repository out through the job context', () => {
  for (const rel of ['../../../.github/workflows/build-index.yml', '../../../.github/workflows/append-on-close.yml', '../../../.github/workflows/selfcheck.yml', '../../../.github/workflows/triage.md']) {
    const text = read(rel);
    assert.ok(!text.includes('github.job_workflow'), `${rel} uses a github.job_workflow_* field, which does not exist`);
    assert.match(text, /repository: \$\{\{ job\.workflow_repository \}\}\n\s+ref: \$\{\{ job\.workflow_sha \}\}/, rel);
  }
});

test('the reusable workflows expose the artifact retention and pass it to every publish', () => {
  const action = read('../../../actions/publish-index/action.yml');
  const actionDefault = /retention-days:\n\s+description: [^\n]*\n\s+default: '(\d+)'/.exec(action)?.[1];
  for (const rel of ['../../../.github/workflows/build-index.yml', '../../../.github/workflows/append-on-close.yml']) {
    const text = read(rel);
    const inputDefault = /retention-days:\n\s+description: [^\n]*\n\s+type: number\n\s+default: (\d+)/.exec(text)?.[1];
    assert.equal(inputDefault, actionDefault, `${rel} defaults to what the action defaults to`);
    const publishes = text.match(/uses: \.\/\.knowledge-bot\/auto-triage\/actions\/publish-index\n(?:\s+[^\n]+\n)+?(?=\s*(?:-|#)|$)/g) ?? [];
    assert.ok(publishes.length > 0, `${rel} publishes`);
    for (const block of publishes) assert.match(block, /retention-days: \$\{\{ inputs\.retention-days \}\}/, `${rel}: ${block}`);
  }
});

test('the index writers share one concurrency group and queue instead of replacing each other', () => {
  const groups = ['../../../.github/workflows/build-index.yml', '../../../.github/workflows/append-on-close.yml'].map((rel) => {
    const block = /\n {4}concurrency:\n((?: {6}[^\n]+\n)+)/.exec(read(rel))?.[1] ?? '';
    assert.match(block, /queue: max\n/, `${rel} keeps every pending run`);
    assert.match(block, /cancel-in-progress: false\n/, `${rel} never cancels a running writer`);
    return /group: (\S+)/.exec(block)?.[1];
  });
  assert.ok(groups[0]);
  assert.equal(groups[1], groups[0]);
});

test('the append job can write the cache it publishes the index to', () => {
  // issues and pull_request_target runs only read the default branch's caches unless the job asks for more
  assert.match(read('../../../.github/workflows/append-on-close.yml'), /\n {4}cache-mode: write\n/);
});
