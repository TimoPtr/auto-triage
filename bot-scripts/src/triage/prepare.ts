import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config/types.ts';
import type { Embedder } from '../embed/embedder.ts';
import { retrieve, type RetrievalResults } from '../retrieval/retrieve.ts';
import type { RankedList } from '../retrieval/rrf.ts';
import { readMeta } from '../store/db.ts';
import { cleanIssueText } from '../text/clean.ts';
import { HANDOFF_VERSION, HANDOFF_EXCERPTS, toExcerpt, type Excerpt, type Handoff, type ReleaseInfo } from './handoff.ts';
import type { TriageIssue } from './issue.ts';
import { triageSettings } from './settings.ts';
import { threadOf } from './thread.ts';

/** The live forum search carries the question in a URL; the cleaned text is cut to this. */
export const LIVE_QUERY_MAX_CHARS = 300;

export type GateReason = 'ok' | 'pull-request' | 'bot-author' | 'parent-issue' | 'empty-issue' | 'no-usable-index' | 'below-min-similarity' | 'no-excerpts';

export interface TriageDecision { shouldContinue: boolean; reason: GateReason; bestSimilarity: number }

export interface PrepareInput {
  config: Config;
  db: DatabaseSync | null;
  embedder: Embedder | null;
  issue: TriageIssue;
  repository: string;
  /** Extra ranked lists (a live forum search); a function is called only once the gate has passed, with the cleaned question. */
  liveLists?: RankedList[] | ((question: string) => Promise<RankedList[]>);
  /** Issue numbers of the repository whose earlier bot comment was downvoted or dismissed. */
  suppressed?: Set<number>;
  now?: Date;
}

/** The first retrieved issue of the repository that is suppressed and at or above the floor. */
function demotionOf(results: RetrievalResults, repository: string, suppressed: Set<number>, floor: number): { issue: number; similarity: number } | null {
  for (const r of results) {
    if (r.source !== 'issue' || r.origin !== repository) continue;
    const number = Number(r.sourceId);
    const similarity = r.scores.itemSimilarity ?? r.scores.similarity;
    if (suppressed.has(number) && similarity !== null && similarity >= floor) return { issue: number, similarity };
  }
  return null;
}

/** `#<number>` of every merged pull request of `origin` whose body links the issue, ascending. */
export function fixedBy(db: DatabaseSync, origin: string, issueNumber: number): string[] {
  const rows = db.prepare(
    `SELECT source_id FROM items WHERE source = 'pull' AND origin = ? AND json_extract(outcome, '$.state') = 'merged'
     AND EXISTS (SELECT 1 FROM json_each(json_extract(outcome, '$.linkedIssues')) WHERE value = ?)
     ORDER BY CAST(source_id AS INTEGER)`,
  ).all(origin, issueNumber) as unknown as { source_id: string }[];
  return rows.map((r) => `#${r.source_id}`);
}

/** Whether the index holds any release of the origin; without one, a missing release says nothing. */
export function releasesIndexed(db: DatabaseSync, origin: string): boolean {
  return db.prepare(`SELECT 1 FROM items WHERE source = 'release' AND origin = ? LIMIT 1`).get(origin) !== undefined;
}

/**
 * The tag of the earliest stable release of `origin` whose notes link the pull, or null.
 * Release notes link merged pulls by their full URL; the number is matched as a whole.
 */
export function releaseOf(db: DatabaseSync, origin: string, pullNumber: number): string | null {
  const rows = db.prepare(
    `SELECT DISTINCT i.source_id AS tag, i.created_at AS date, c.text AS text FROM items i JOIN chunks c ON c.item_id = i.id
     WHERE i.source = 'release' AND i.origin = ? AND json_extract(i.outcome, '$.prerelease') IS NOT 1 AND c.text LIKE ?
     ORDER BY i.created_at`,
  ).all(origin, `%/${origin}/pull/${pullNumber}%`) as unknown as { tag: string; date: string; text: string }[];
  const link = new RegExp(`https://github\\.com/${origin.replace(/[.\\]/g, '\\$&')}/pull/${pullNumber}(?!\\d)`);
  return rows.find((r) => link.test(r.text))?.tag ?? null;
}

/** The release in which every fixing pull has shipped: the latest of their releases, or null when one is still unreleased. */
export function fixedIn(db: DatabaseSync, origin: string, fixedBy: string[]): string | null {
  let latest: { tag: string; date: string } | null = null;
  for (const ref of fixedBy) {
    const tag = releaseOf(db, origin, Number(ref.replace('#', '')));
    if (tag === null) return null;
    const date = (db.prepare(`SELECT created_at FROM items WHERE source = 'release' AND origin = ? AND source_id = ?`).get(origin, tag) as { created_at: string }).created_at;
    if (!latest || date > latest.date) latest = { tag, date };
  }
  return latest?.tag ?? null;
}

/** The index row id of an issue, when the index already holds it (re-check of an indexed issue). */
export function indexedItemId(db: DatabaseSync, origin: string, issueNumber: number): number | null {
  const row = db.prepare(`SELECT id FROM items WHERE source = 'issue' AND origin = ? AND source_id = ?`).get(origin, String(issueNumber)) as { id: number } | undefined;
  return row ? Number(row.id) : null;
}

function gate(issue: TriageIssue, question: string, db: DatabaseSync | null, embedder: Embedder | null): GateReason {
  if (issue.isPullRequest) return 'pull-request';
  if (issue.authorType === 'Bot') return 'bot-author';
  // an issue tracking sub-issues retrieves its own children; a comment listing them adds nothing
  if (issue.subIssues > 0) return 'parent-issue';
  if (question.trim() === '') return 'empty-issue';
  if (!db || !embedder) return 'no-usable-index';
  return 'ok';
}

/** An excerpt with the rest of its thread, the fixing pulls of an issue and the stable release that ships an issue's fix or a merged pull. */
function excerptOf(db: DatabaseSync, result: RetrievalResults[number], id: number, indexed: Map<string, boolean>): Excerpt {
  const known = (origin: string): boolean => {
    if (!indexed.has(origin)) indexed.set(origin, releasesIndexed(db, origin));
    return indexed.get(origin) as boolean;
  };
  const info = (release: string | null): ReleaseInfo => ({ release, releasesIndexed: known(result.origin) });
  const thread = threadOf(db, result);
  if (result.source === 'issue') {
    const fixes = fixedBy(db, result.origin, Number(result.sourceId));
    return toExcerpt(result, id, fixes, info(fixes.length ? fixedIn(db, result.origin, fixes) : null), thread);
  }
  if (result.source === 'pull' && result.outcome?.state === 'merged') return toExcerpt(result, id, [], info(releaseOf(db, result.origin, Number(result.sourceId))), thread);
  return toExcerpt(result, id, [], undefined, thread);
}

/**
 * Decides whether the agent runs and, when it does, builds the handoff: the
 * cleaned issue and the closest excerpts, with the issue itself excluded.
 */
export async function prepareTriage({ config, db, embedder, issue, repository, liveLists = [], suppressed = new Set(), now = new Date() }: PrepareInput): Promise<{ decision: TriageDecision; handoff: Handoff | null }> {
  const settings = triageSettings(config);
  const cleaned = cleanIssueText(issue.body);
  const question = [issue.title, cleaned.text].filter(Boolean).join('\n\n');
  const stop = (reason: GateReason, bestSimilarity = 0) => ({ decision: { shouldContinue: false, reason, bestSimilarity }, handoff: null });

  const reason = gate(issue, question, db, embedder);
  if (reason !== 'ok' || !db || !embedder) return stop(reason);

  // retrieve cleans the raw text itself and lifts fenced logs into the lexical query
  const lists = typeof liveLists === 'function' ? await liveLists(question.slice(0, LIVE_QUERY_MAX_CHARS)) : liveLists;
  const results = await retrieve(db, embedder, `${issue.title}\n\n${issue.body}`, {
    k: HANDOFF_EXCERPTS, minSimilarity: settings.minSimilarity, excludeItemId: indexedItemId(db, repository, issue.number) ?? undefined, liveLists: lists, now,
  });
  if (results.bestSimilarity < settings.minSimilarity) return stop('below-min-similarity', results.bestSimilarity);
  if (results.length === 0) return stop('no-excerpts', results.bestSimilarity);

  const indexed = new Map<string, boolean>();
  const handoff: Handoff = {
    version: HANDOFF_VERSION,
    product: { name: config.product.name, slug: config.product.slug },
    repository,
    issue: { number: issue.number, title: issue.title, body: cleaned.text, logs: cleaned.logs, labels: issue.labels, createdAt: issue.createdAt },
    excerpts: results.map((r, id) => excerptOf(db, r, id, indexed)),
    thresholds: { answer: settings.answer, links: settings.links },
    retrieval: { bestSimilarity: results.bestSimilarity, minSimilarity: settings.minSimilarity, indexBuiltAt: readMeta(db).built_at ?? null, demote: demotionOf(results, repository, suppressed, settings.suppressSimilarity) },
  };
  return { decision: { shouldContinue: true, reason: 'ok', bestSimilarity: results.bestSimilarity }, handoff };
}
