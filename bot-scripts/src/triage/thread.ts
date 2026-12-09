import type { DatabaseSync } from 'node:sqlite';

/** Characters of thread text handed over per excerpt, on top of the matched chunk. */
export const THREAD_MAX_CHARS = 3000;
/** Upper bound of one thread entry, so a single long comment cannot spend the whole budget. */
export const THREAD_ENTRY_MAX_CHARS = 1200;
/** Sources whose items are conversations; docs, code and releases have no thread. */
const THREAD_SOURCES = new Set(['issue', 'pull', 'discussion', 'forum']);

/** One other part of the item an excerpt comes from. `role` is the index's author role, never taken from the text. */
export interface ThreadEntry { kind: string; role: string | null; date: string; text: string }

/** The parts kept, in the order of the conversation, and how many the budget left out. */
export interface Thread { entries: ThreadEntry[]; omitted: number }

export const NO_THREAD: Thread = { entries: [], omitted: 0 };

interface Row { seq: number; kind: string; text: string; author_role: string | null; created_at: string }

/** Lower is kept first: the opening post, then what settles a thread, then the rest, review talk last. */
function priority(row: Row): number {
  if (row.kind === 'review') return 3;
  if (row.kind === 'body') return 0;
  if (row.kind === 'answer' || row.author_role === 'maintainer') return 1;
  return 2;
}

/**
 * The rest of the conversation around a retrieved chunk, read from the index: the opening
 * post first, then accepted answers and maintainer comments, then the other comments, each
 * group newest first, until `THREAD_MAX_CHARS` is spent. The matched chunk is left out, it
 * is the excerpt's own text. Entries come back in the order of the conversation.
 */
export function threadOf(db: DatabaseSync, { itemId, chunkId, source }: { itemId: number; chunkId: number; source: string }): Thread {
  if (!THREAD_SOURCES.has(source)) return NO_THREAD;
  const rows = (db.prepare(
    `SELECT seq, kind, text, author_role, created_at FROM chunks WHERE item_id = ? AND id != ? AND trim(text) != '' ORDER BY seq`,
  ).all(itemId, chunkId) as unknown as Row[]);
  const ranked = rows.slice().sort((a, b) => priority(a) - priority(b) || (a.kind === 'body' ? a.seq - b.seq : b.seq - a.seq));
  const kept: { seq: number; entry: ThreadEntry }[] = [];
  let budget = THREAD_MAX_CHARS;
  for (const row of ranked) {
    if (budget <= 0) break;
    const text = row.text.slice(0, Math.min(THREAD_ENTRY_MAX_CHARS, budget));
    budget -= text.length;
    kept.push({ seq: row.seq, entry: { kind: row.kind, role: row.author_role ?? null, date: row.created_at.slice(0, 10), text } });
  }
  return { entries: kept.sort((a, b) => a.seq - b.seq).map((k) => k.entry), omitted: rows.length - kept.length };
}
