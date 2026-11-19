import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openDb, activeRelease } from '../src/db.js';
import { prepareCandidate, parseDocument } from '../src/ingest.js';
import { checkIntegrity, checkRetrieval, checkAnswers } from '../src/release-checks.js';
import { handleQuestion } from '../src/agent.js';
import { retrieve } from '../src/retrieve.js';
import { evaluateNext, performanceReport, recordReview } from '../src/live-eval.js';

const load = async (p) => JSON.parse(await readFile(new URL(`../${p}`, import.meta.url), 'utf8'));
const dir = (v) => new URL(`../sample-data/knowledge-${v}/`, import.meta.url);

async function publishedDb() {
  const db = await openDb();
  const { candidateId } = await prepareCandidate(db, dir('v1'));
  await checkIntegrity(db, candidateId);
  await checkRetrieval(db, candidateId, await load('eval/retrieval-cases.json'));
  await checkAnswers(db, candidateId, await load('eval/answer-cases.json'));
  const { rows } = await db.query('SELECT kb_publish($1, NULL, $2, $3) AS id', [candidateId, 'test', 'initial']);
  return { db, release: rows[0].id, candidateId };
}

test('parser reports extraction warnings instead of failing silently', () => {
  const doc = parseDocument('---\ntitle: x\n---\n## Empty\n\n## Fees\nTen credits.');
  assert.deepEqual(doc.warnings, ['empty section: Empty', 'missing region']);
});

test('publication is refused until every release gate passes', async () => {
  const db = await openDb();
  const { candidateId } = await prepareCandidate(db, dir('v1'));
  await assert.rejects(db.query('SELECT kb_publish($1, NULL, $2, $3)', [candidateId, 'r', 'n']), /release gates not passed/);
  await checkIntegrity(db, candidateId);
  await assert.rejects(db.query('SELECT kb_publish($1, NULL, $2, $3)', [candidateId, 'r', 'n']), /retrieval, answers/);
});

test('all three gates pass on the sample corpus', async () => {
  const db = await openDb();
  const { candidateId } = await prepareCandidate(db, dir('v1'));
  assert.equal((await checkIntegrity(db, candidateId)).passed, true);
  const retrieval = await checkRetrieval(db, candidateId, await load('eval/retrieval-cases.json'));
  assert.equal(retrieval.passed, true, JSON.stringify(retrieval.misses));
  assert.deepEqual(retrieval.leaks, []);
  const answers = await checkAnswers(db, candidateId, await load('eval/answer-cases.json'));
  assert.equal(answers.passed, true, JSON.stringify(answers.failures));
});

test('publish refuses a stale baseline (two operators cannot overwrite each other)', async () => {
  const { db, release } = await publishedDb();
  const { candidateId } = await prepareCandidate(db, dir('v2'));
  await checkIntegrity(db, candidateId);
  await checkRetrieval(db, candidateId, await load('eval/retrieval-cases.json'));
  await checkAnswers(db, candidateId, await load('eval/answer-cases.json'));
  await assert.rejects(db.query('SELECT kb_publish($1, NULL, $2, $3)', [candidateId, 'r', 'n']), /active release changed/);
  await db.query('SELECT kb_publish($1, $2, $3, $4)', [candidateId, release, 'r', 'n']);
});

test('update path re-embeds only changed regions; unchanged source is a no-op', async () => {
  const { db } = await publishedDb();
  const second = await prepareCandidate(db, dir('v2'));
  assert.deepEqual(second.report.changed, ['EV']);
  assert.deepEqual(second.report.unchanged, ['NL', 'SP']);
  assert.equal(second.report.embedded_passages, 5);
  const again = await prepareCandidate(db, dir('v1'));
  assert.equal(again.noop, true);
});

test('retrieval is isolated to one region and pinned to the active release', async () => {
  const { db } = await publishedDb();
  const { rows } = await db.query("SELECT manifest FROM kb_releases r JOIN kb_active a ON a.release_id = r.id");
  for (const region of ['NL', 'EV', 'SP']) {
    const got = await retrieve(db, { region, question: 'membership fee renewal guest', limit: 8 });
    assert.ok(got.length > 0);
    assert.ok(got.every((p) => p.revision_id === rows[0].manifest[region]));
  }
  assert.deepEqual(await retrieve(db, { region: 'WX', question: 'fee' }), []);
});

test('unpublished candidate text is invisible to live answers until publish', async () => {
  const { db } = await publishedDb();
  await prepareCandidate(db, dir('v2'));
  const a = await handleQuestion(db, { question: 'What is the membership fee?', region: 'EV' });
  assert.match(a.answer, /90 credits/);
});

test('rollback restores the old answer without re-embedding', async () => {
  const { db, release: v1 } = await publishedDb();
  const { candidateId } = await prepareCandidate(db, dir('v2'));
  await checkIntegrity(db, candidateId);
  await checkRetrieval(db, candidateId, await load('eval/retrieval-cases.json'));
  await checkAnswers(db, candidateId, await load('eval/answer-cases.json'));
  const { rows: [{ id: v2 }] } = await db.query('SELECT kb_publish($1, $2, $3, $4) AS id', [candidateId, v1, 'r', 'price update']);
  assert.match((await handleQuestion(db, { question: 'What is the membership fee?', region: 'EV' })).answer, /110 credits/);
  const before = (await db.query('SELECT count(*)::int AS n FROM kb_chunks')).rows[0].n;
  await db.query('SELECT kb_rollback($1, $2, $3, $4)', [v1, v2, 'r', 'withdrawn']);
  assert.match((await handleQuestion(db, { question: 'What is the membership fee?', region: 'EV' })).answer, /90 credits/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM kb_chunks')).rows[0].n, before);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM kb_releases')).rows[0].n, 3);
});

test('live evaluation: healthy answers, refusals and a tampered citation', async () => {
  const { db } = await publishedDb();
  await handleQuestion(db, { question: 'What is the membership fee?', region: 'NL' });
  await handleQuestion(db, { question: 'What is the membership fee?', region: 'WX' });
  const bad = await handleQuestion(db, { question: 'Can I apply online?', region: 'SP' });
  await db.query(`UPDATE agent_turns SET citations = '["https://docs.example.com/policies/eastvale#fees"]' WHERE id = $1`, [bad.turnId]);

  const outcomes = [];
  let r;
  while ((r = await evaluateNext(db))) outcomes.push(r.outcome);
  assert.deepEqual(outcomes, ['healthy', 'healthy', 'critical']);

  const report = await performanceReport(db);
  assert.equal(report.critical, 1);
  assert.equal(report.unresolved, 1);
  const { rows: [{ id }] } = await db.query("SELECT id FROM eval_runs WHERE outcome = 'critical'");
  await recordReview(db, { runId: id, reviewer: 'qa', disposition: 'resolved', note: 'fixed citation formatting' });
  assert.equal((await performanceReport(db)).unresolved, 0);
});

test('a judge score can raise review but never hide a critical finding', async () => {
  const { db } = await publishedDb();
  await handleQuestion(db, { question: 'What is the membership fee?', region: 'NL' });
  const r = await evaluateNext(db, { judge: async () => ({ relevance: 4, support: 1, completeness: 4 }) });
  assert.equal(r.outcome, 'review');
  assert.equal(r.findings[0].code, 'judge_low_support');
});

test('evaluation leases: expired work is reclaimed, late results are rejected, budget is 3', async () => {
  const { db } = await publishedDb();
  await handleQuestion(db, { question: 'What is the membership fee?', region: 'NL' });
  const t0 = new Date('2030-01-01T00:00:00Z');
  const claim = async (t) => (await db.query('SELECT * FROM eval_claim($1)', [t])).rows[0];
  const first = await claim(t0);
  assert.equal(await claim(t0), undefined, 'leased work is not claimed twice');
  const t1 = new Date(t0.getTime() + 16 * 60_000);
  const second = await claim(t1);
  assert.equal(second.attempts, 2);
  const late = await db.query('SELECT eval_save($1, $2, $3, $4, $5) AS ok', [first.id, first.lease_token, 'healthy', '{}', t1]);
  assert.equal(late.rows[0].ok, false, 'a replaced worker cannot save');
  const t2 = new Date(t1.getTime() + 16 * 60_000);
  assert.equal((await claim(t2)).attempts, 3);
  const t3 = new Date(t2.getTime() + 16 * 60_000);
  assert.equal(await claim(t3), undefined, 'no fourth attempt');
  assert.equal((await db.query('SELECT eval_mark_exhausted($1) AS n', [t3])).rows[0].n, 1);
  assert.equal((await performanceReport(db)).evaluator_errors, 1);
});

test('synthetic test traffic is excluded from live quality numbers', async () => {
  const { db } = await publishedDb();
  await handleQuestion(db, { question: 'What is the membership fee?', region: 'NL', isTest: true });
  while (await evaluateNext(db)) { /* drain */ }
  assert.equal((await performanceReport(db)).evaluated, 0);
  assert.ok(await activeRelease(db));
});
