import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = mkdtempSync(join(tmpdir(), 'kb-compare-eval-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const cli = fileURLToPath(new URL('../../src/cli/compare-eval.ts', import.meta.url));
const REGRESSION_EXIT = 3;

const scored = (id: string) => ({ id, relation: 'duplicate', split: 'test', expectedSources: ['issue'], ranked: [], firstRank: 1, bestSimilarity: 0.9, positive: true });
const jsonl = (name: string, rows: object[]) => {
  const path = join(tmp, name);
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  return path;
};
const all = Array.from({ length: 40 }, (_, i) => scored(`c${i}`));
const a = jsonl('a.jsonl', all);
const b = jsonl('b.jsonl', all.slice(0, 20));
const errors = jsonl('errors.jsonl', all.slice(20).map((r) => ({ id: r.id, reason: 'expected not in index: issue 1' })));

test('without --errors the cases run B lost only shrink the comparison', () => {
  const result = spawnSync(process.execPath, [cli, a, b, '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([JSON.parse(result.stdout).n, JSON.parse(result.stdout).lost], [20, 0]);
});

test('--errors counts the cases run B lost as misses and reports the regression', () => {
  const result = spawnSync(process.execPath, [cli, a, b, '--errors', errors, '--json'], { encoding: 'utf8' });
  assert.equal(result.status, REGRESSION_EXIT, result.stderr);
  const comparison = JSON.parse(result.stdout);
  assert.deepEqual([comparison.n, comparison.lost, comparison.regression], [40, 20, true]);
  const text = spawnSync(process.execPath, [cli, a, b, '--errors', errors], { encoding: 'utf8' });
  assert.match(text.stdout, /40 paired cases \(20 no longer scored, counted as misses\).*REGRESSION/);
});
