#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { compareRuns, type CaseResult } from '../eval/metrics.ts';
import type { EvalError } from '../eval/run.ts';

/** Exit code when run B regressed against run A, so a workflow can gate on it. */
const REGRESSION_EXIT = 3;

const { values, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: 'boolean', default: false }, seed: { type: 'string', default: '1' }, errors: { type: 'string' } } });
if (positionals.length !== 2) {
  console.error('usage: compare-eval <a/cases.jsonl> <b/cases.jsonl> [--errors <b/errors.jsonl>] [--json] [--seed 1]');
  process.exit(2);
}
const read = <T>(path: string): T[] => readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
// The cases run B failed to score: without them a source that left the index would only shrink the comparison.
const lostInB = values.errors ? read<EvalError>(values.errors).map((e) => e.id) : [];
const comparison = compareRuns(read<CaseResult>(positionals[0]), read<CaseResult>(positionals[1]), { seed: Number(values.seed), lostInB });
if (values.json) console.log(JSON.stringify(comparison, null, 2));
else {
  const sign = comparison.deltaRecallAt5 >= 0 ? '+' : '';
  const lost = comparison.lost ? ` (${comparison.lost} no longer scored, counted as misses)` : '';
  console.log(`${comparison.n} paired cases${lost}, recall@5 ${sign}${comparison.deltaRecallAt5.toFixed(1)} points (95% CI ${comparison.ci95[0].toFixed(1)} to ${comparison.ci95[1].toFixed(1)})${comparison.regression ? ': REGRESSION' : ''}`);
}
process.exit(comparison.regression ? REGRESSION_EXIT : 0);
