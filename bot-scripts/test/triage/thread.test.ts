import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeIndex } from '../../src/store/writer.ts';
import { openDatabase } from '../../src/store/db.ts';
import { threadOf, THREAD_MAX_CHARS, THREAD_ENTRY_MAX_CHARS } from '../../src/triage/thread.ts';
import type { IndexChunk, IndexItem, SourceKind } from '../../src/providers/types.ts';
import type { DatabaseSync } from 'node:sqlite';

const tmp = mkdtempSync(join(tmpdir(), 'kb-thread-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const embedder = { modelKey: 'fake@1@q8@cls', dimensions: 4, async embed(texts: string[]) { return texts.map(() => Float32Array.from([1, 0, 0, 0])); } };
const chunk = (seq: number, kind: IndexChunk['kind'], text: string, authorRole: IndexChunk['authorRole'] = 'user'): IndexChunk => ({
  seq, kind, heading: null, anchor: null, text, logs: null, createdAt: `2025-03-${String(seq + 1).padStart(2, '0')}T00:00:00Z`, authorRole,
});
const item = (sourceId: string, source: SourceKind, chunks: IndexChunk[]): IndexItem => ({
  source, provider: 'github', origin: 'o/r', sourceId, url: `https://x/${source}/${sourceId}`, title: `item ${sourceId}`, audience: 'user',
  createdAt: '2025-03-01T00:00:00Z', updatedAt: null, outcome: null, extra: null, chunks,
});

let db: DatabaseSync;
test.before(async () => {
  async function* items() {
    yield item('1', 'issue', [
      chunk(0, 'body', 'Widget stops after reboot', 'reporter'),
      chunk(1, 'comment', 'Same here on a tablet'),
      chunk(2, 'comment', 'Battery optimisation kills the worker; exempt the app', 'maintainer'),
      chunk(3, 'comment', '', 'user'),
      chunk(4, 'comment', 'That worked, thanks', 'reporter'),
    ]);
    yield item('2', 'issue', [
      chunk(0, 'body', 'b'.repeat(2000), 'reporter'),
      chunk(1, 'comment', 'old user comment '.repeat(40)),
      chunk(2, 'comment', 'm'.repeat(1000), 'maintainer'),
      chunk(3, 'comment', 'n'.repeat(1000), 'maintainer'),
      chunk(4, 'comment', 'latest user comment'),
    ]);
    yield item('3', 'pull', [chunk(0, 'body', 'Fix widget refresh', 'reporter'), chunk(1, 'review', 'Widget.kt:10\nwhy a worker?', 'maintainer'), chunk(2, 'review', 'Widget.kt:10\nit survives a reboot', 'reporter')]);
    yield item('widgets', 'docs', [chunk(0, 'section', 'Widgets refresh on tap', null), chunk(1, 'section', 'Widgets need a server', null)]);
  }
  await writeIndex({ items: items(), embedder, outPath: join(tmp, 'knowledge.sqlite'), meta: {} });
  db = openDatabase(join(tmp, 'knowledge.sqlite'), { readOnly: true });
});
test.after(() => db?.close());

const ids = (sourceId: string, seq: number): { itemId: number; chunkId: number; source: string } => {
  const row = db.prepare(`SELECT i.id AS itemId, c.id AS chunkId, i.source FROM items i JOIN chunks c ON c.item_id = i.id WHERE i.source_id = ? AND c.seq = ?`).get(sourceId, seq) as { itemId: number; chunkId: number; source: string };
  return { itemId: Number(row.itemId), chunkId: Number(row.chunkId), source: row.source };
};

test('returns the rest of the conversation in order, without the matched chunk or empty parts', () => {
  const thread = threadOf(db, ids('1', 1));
  assert.deepEqual(thread.entries, [
    { kind: 'body', role: 'reporter', date: '2025-03-01', text: 'Widget stops after reboot' },
    { kind: 'comment', role: 'maintainer', date: '2025-03-03', text: 'Battery optimisation kills the worker; exempt the app' },
    { kind: 'comment', role: 'reporter', date: '2025-03-05', text: 'That worked, thanks' },
  ]);
  assert.equal(thread.omitted, 0);
  assert.ok(threadOf(db, ids('1', 0)).entries.every((e) => e.kind === 'comment'), 'a matched body is not repeated');
});

test('spends the budget on the opening post, then maintainers, newest first', () => {
  const thread = threadOf(db, ids('2', 4));
  assert.deepEqual(thread.entries.map((e) => [e.kind, e.role, e.text.length]), [
    ['body', 'reporter', THREAD_ENTRY_MAX_CHARS], ['comment', 'maintainer', 800], ['comment', 'maintainer', 1000],
  ]);
  assert.equal(thread.entries.reduce((n, e) => n + e.text.length, 0), THREAD_MAX_CHARS);
  assert.equal(thread.omitted, 1);
});

test('keeps review talk behind everything else and gives docs no thread', () => {
  assert.deepEqual(threadOf(db, ids('3', 0)).entries.map((e) => e.kind), ['review', 'review']);
  assert.deepEqual(threadOf(db, ids('widgets', 0)), { entries: [], omitted: 0 });
});
