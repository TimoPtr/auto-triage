import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toExcerpt, validateHandoff, HandoffError, EXCERPT_MAX_CHARS } from '../../src/triage/handoff.ts';
import { result, sampleHandoff } from './fixtures.ts';

test('maps a retrieval result to an excerpt with the outcome of its source', () => {
  const issue = toExcerpt(result(), 0, ['#5644']);
  assert.deepEqual(issue.outcome, { state: 'closed', reason: 'completed', fixedBy: ['#5644'], solved: null, closedAt: null, release: null, releasesIndexed: false });
  const closed = toExcerpt(result({ outcome: { state: 'closed', stateReason: 'completed', closedAt: '2025-03-04T10:00:00Z' } }), 6, ['#5644'], { release: '2025.4.1', releasesIndexed: true });
  assert.deepEqual(closed.outcome, { state: 'closed', reason: 'completed', fixedBy: ['#5644'], solved: null, closedAt: '2025-03-04', release: '2025.4.1', releasesIndexed: true });
  assert.equal(issue.id, 0); assert.equal(issue.date, '2025-01-12'); assert.equal(issue.scores.similarity, 0.8);
  assert.equal(toExcerpt(result({ source: 'docs', outcome: null }), 1, []).outcome, null);
  assert.deepEqual(toExcerpt(result({ source: 'forum', outcome: { solved: true } }), 2, []).outcome, { state: null, reason: null, fixedBy: [], solved: true, closedAt: null, release: null, releasesIndexed: false });
  assert.deepEqual(toExcerpt(result({ source: 'pull', outcome: { state: 'merged', mergedAt: '2025-02-01T00:00:00Z', closedAt: '2025-02-01T00:00:00Z' } }), 3, ['#1'], { release: '2025.3.0', releasesIndexed: true }).outcome, { state: 'merged', reason: null, fixedBy: [], solved: null, closedAt: '2025-02-01', release: '2025.3.0', releasesIndexed: true });
  assert.deepEqual(toExcerpt(result({ source: 'pull', outcome: { state: 'closed', closedAt: '2025-04-09T00:00:00Z' } }), 5, []).outcome, { state: 'closed', reason: 'not merged', fixedBy: [], solved: null, closedAt: '2025-04-09', release: null, releasesIndexed: false });
  assert.equal(toExcerpt(result({ text: 'x'.repeat(2000) }), 4, []).text.length, EXCERPT_MAX_CHARS);
  assert.deepEqual([issue.thread, issue.threadOmitted], [[], 0]);
  const entry = { kind: 'comment', role: 'maintainer', date: '2025-01-13', text: 'Exempt the app from battery optimisation' };
  const threaded = toExcerpt(result(), 7, [], undefined, { entries: [entry], omitted: 3 });
  assert.deepEqual([threaded.thread, threaded.threadOmitted], [[entry], 3]);
});

test('validates a built handoff and rejects one that does not match the schema', () => {
  const handoff = sampleHandoff();
  assert.equal(validateHandoff(JSON.parse(JSON.stringify(handoff))).issue.number, 7612);
  assert.throws(() => validateHandoff({ ...handoff, excerpts: [{ ...handoff.excerpts[0], url: null }] }), (e) => e instanceof HandoffError && /url/.test(e.message));
  assert.throws(() => validateHandoff({ ...handoff, version: 1 }), HandoffError);
  const entry = { kind: 'comment', role: 'maintainer', date: '2025-01-13', text: 'Exempt the app' };
  assert.equal(validateHandoff({ ...handoff, excerpts: [{ ...handoff.excerpts[0], thread: [entry] }] }).excerpts[0].thread.length, 1);
  assert.throws(() => validateHandoff({ ...handoff, excerpts: [{ ...handoff.excerpts[0], thread: [{ ...entry, role: 'owner' }] }] }), (e) => e instanceof HandoffError && /thread/.test(e.message));
  assert.throws(() => validateHandoff({ ...handoff, extra: 1 }), HandoffError);
});
