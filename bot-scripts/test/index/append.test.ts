import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config/load.ts';
import { writeIndex } from '../../src/store/writer.ts';
import { openDatabase } from '../../src/store/db.ts';
import { appendItem, parseItemRef, resolveCommit } from '../../src/index/append.ts';
import type { IndexItem } from '../../src/providers/types.ts';
import type { Config } from '../../src/config/types.ts';

const tmp = mkdtempSync(join(tmpdir(), 'kb-append-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const fixtures = fileURLToPath(new URL('../fixtures/', import.meta.url));
const issues = JSON.parse(readFileSync(join(fixtures, 'github/issues-page.json'), 'utf8'));
const pulls = JSON.parse(readFileSync(join(fixtures, 'github/pulls-page.json'), 'utf8'));
const config = loadConfig(join(fixtures, 'config/android.yaml'));
const repo = 'home-assistant/android';
const mergeSha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const embedder = { modelKey: 'fake@1@q8@cls', dimensions: 4, async embed(t) { return t.map(() => Float32Array.from([1, 0, 0, 0])); } };
const client = {
  async getJson(path) { const n = Number(path.split('/').pop()); return path.includes('/pulls/') ? pulls.find((p) => p.number === n) : issues.find((i) => i.number === n); },
  async *paginate(path: string) { if (path === `/repos/${repo}/commits/${mergeSha}/pulls`) yield* [{ number: 39, merge_commit_sha: otherSha }, { number: 40, merge_commit_sha: mergeSha }]; },
  async graphqlPartial(query: string): Promise<any> { return { data: { repository: Object.fromEntries(Array.from(query.matchAll(/\b(p\d+):/g), ([, alias]) => [alias, { closingIssuesReferences: { nodes: [{ number: 12 }] } }])) }, errors: [] }; },
};
const seed: IndexItem = { source: 'issue', provider: 'github', origin: repo, sourceId: '12', url: 'https://x/12', title: 'Old title', audience: 'user', createdAt: '2025-03-01T00:00:00Z', updatedAt: null, outcome: null, extra: null, chunks: [{ seq: 0, kind: 'body', text: 'old text', logs: null, createdAt: '2025-03-01T00:00:00Z' }] };
async function freshIndex(name: string) { const path = join(tmp, name); async function* items() { yield seed; } await writeIndex({ items: items(), embedder, outPath: path, meta: {} }); return path; }
function titleOf(path: string, sourceId: string) { const db = openDatabase(path, { readOnly: true }); const row = db.prepare('SELECT title FROM items WHERE source_id = ?').get(sourceId); db.close(); return row?.title ?? null; }

test('parseItemRef accepts issue, pull and commit references', () => {
  assert.deepEqual(parseItemRef('issue:12'), { kind: 'issue', number: 12 });
  assert.deepEqual(parseItemRef('pull:40'), { kind: 'pull', number: 40 });
  assert.deepEqual(parseItemRef(`commit:${mergeSha}`), { kind: 'commit', sha: mergeSha });
  assert.throws(() => parseItemRef('discussion:1'), /issue:<n>, pull:<n> or commit:<sha>/);
  assert.throws(() => parseItemRef('issue:x'), /issue:<n>, pull:<n> or commit:<sha>/);
  assert.throws(() => parseItemRef('commit:abc1234'), /commit:<sha>/);
});

test('resolveCommit finds the pull request a commit merged, and nothing for a direct push', async () => {
  assert.deepEqual(await resolveCommit({ client, repo, sha: mergeSha }), { kind: 'pull', number: 40 });
  assert.equal(await resolveCommit({ client, repo, sha: 'c'.repeat(40) }), null);
});

test('upserts the pull request merged by a commit', async () => {
  const indexPath = await freshIndex('commit.sqlite');
  const result = await appendItem({ config, repo, ref: { kind: 'commit', sha: mergeSha }, indexPath, embedder, client });
  assert.equal(result.action, 'upserted');
  assert.equal(titleOf(indexPath, '40'), 'Re-register widgets after boot');
});

test('skips a commit that merged no pull request', async () => {
  const indexPath = await freshIndex('direct-push.sqlite');
  const result = await appendItem({ config, repo, ref: { kind: 'commit', sha: 'c'.repeat(40) }, indexPath, embedder, client });
  assert.equal(result.action, 'skipped');
  assert.equal(result.changed, false);
});

test('upserts a closed issue, replacing the stale copy', async () => {
  const indexPath = await freshIndex('upsert.sqlite');
  const result = await appendItem({ config, repo, ref: { kind: 'issue', number: 12 }, indexPath, embedder, client });
  assert.equal(result.action, 'upserted');
  assert.equal(titleOf(indexPath, '12'), issues.find((i) => i.number === 12).title);
});

test('upserts a merged pull request', async () => {
  const indexPath = await freshIndex('pull.sqlite');
  const result = await appendItem({ config, repo, ref: { kind: 'pull', number: 40 }, indexPath, embedder, client });
  assert.equal(result.action, 'upserted');
  assert.equal(titleOf(indexPath, '40'), 'Re-register widgets after boot');
});

test('removes an item the config no longer wants', async () => {
  const indexPath = await freshIndex('remove.sqlite');
  const onlyOpen = { ...config, providers: { ...config.providers, github: { ...config.providers.github, [repo]: { ...config.providers.github[repo], issues: { states: ['open'], comments: true } } } } } as Config;
  const result = await appendItem({ config: onlyOpen, repo, ref: { kind: 'issue', number: 12 }, indexPath, embedder, client });
  assert.equal(result.action, 'removed');
  assert.equal(titleOf(indexPath, '12'), null);
});

test('skips a repository or kind the config does not index', async () => {
  const indexPath = await freshIndex('skip.sqlite');
  const result = await appendItem({ config, repo: 'o/other', ref: { kind: 'issue', number: 12 }, indexPath, embedder, client });
  assert.equal(result.action, 'skipped');
  assert.match(result.reason, /o\/other/);
});

test('reports whether the index changed, so a no-op removal is not republished', async () => {
  const indexPath = await freshIndex('changed.sqlite');
  const upserted = await appendItem({ config, repo, ref: { kind: 'issue', number: 12 }, indexPath, embedder, client });
  assert.equal(upserted.changed, true);
  const bot = await appendItem({ config, repo, ref: { kind: 'pull', number: 41 }, indexPath, embedder, client });
  assert.equal(bot.action, 'removed');
  assert.equal(bot.changed, false);
  const skipped = await appendItem({ config, repo: 'o/other', ref: { kind: 'issue', number: 12 }, indexPath, embedder, client });
  assert.equal(skipped.changed, false);
});
