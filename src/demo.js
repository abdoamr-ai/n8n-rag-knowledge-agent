// End-to-end walkthrough: ingest -> gate -> publish -> answer -> evaluate ->
// update one region -> gate -> publish -> roll back.
import { readFile } from 'node:fs/promises';
import { openDb, activeRelease } from './db.js';
import { prepareCandidate } from './ingest.js';
import { checkIntegrity, checkRetrieval, checkAnswers } from './release-checks.js';
import { handleQuestion } from './agent.js';
import { evaluateNext, performanceReport } from './live-eval.js';

const load = async (p) => JSON.parse(await readFile(new URL(`../${p}`, import.meta.url), 'utf8'));
const dir = (v) => new URL(`../sample-data/knowledge-${v}/`, import.meta.url);
const step = (title) => console.log(`\n=== ${title}`);

const db = await openDb();
const retrievalCases = await load('eval/retrieval-cases.json');
const answerCases = await load('eval/answer-cases.json');

async function gateAndPublish(candidateId, note) {
  for (const result of [
    await checkIntegrity(db, candidateId),
    await checkRetrieval(db, candidateId, retrievalCases),
    await checkAnswers(db, candidateId, answerCases),
  ]) {
    const { kind, passed, ...rest } = result;
    console.log(`  gate ${kind.padEnd(9)} ${passed ? 'PASS' : 'FAIL'}`, JSON.stringify(rest));
  }
  const expected = await activeRelease(db);
  const { rows } = await db.query('SELECT kb_publish($1, $2, $3, $4) AS id', [candidateId, expected, 'demo-reviewer', note]);
  console.log(`  published release ${rows[0].id}`);
  return rows[0].id;
}

step('1. Prepare the first candidate from source documents');
const first = await prepareCandidate(db, dir('v1'));
console.log('  report:', JSON.stringify(first.report));

step('2. Try to publish before any release gate has run');
try {
  await db.query('SELECT kb_publish($1, NULL, $2, $3)', [first.candidateId, 'demo-reviewer', 'skip the checks']);
} catch (e) {
  console.log('  refused by the database:', e.message);
}

step('3. Run the three release gates, then publish');
const v1 = await gateAndPublish(first.candidateId, 'Initial knowledge release');

step('4. Answer questions through the live path (each answer is queued for evaluation)');
for (const [question, region] of [
  ['What is the membership fee?', 'EV'],
  ['When does membership renew?', 'NL'],
  ['What is the membership fee?', 'WX'],
  ['What is the membership fee?', undefined],
]) {
  const a = await handleQuestion(db, { question, region, iface: 'slack' });
  console.log(`  [${region ?? '??'}] ${question}\n     -> ${a.kind}: ${a.answer}`);
}

step('5. Live evaluator works the queue (a judge stub stands in for the LLM)');
const judge = async ({ evidence }) => ({ relevance: evidence.length ? 4 : null, support: evidence.length ? 4 : null, completeness: 3 });
let r;
while ((r = await evaluateNext(db, { judge }))) console.log(`  run ${r.runId.slice(0, 8)} -> ${r.outcome}`, JSON.stringify(r.findings));
console.log('  report:', JSON.stringify(await performanceReport(db)));

step('6. Source changes for one region: only that region is re-embedded');
const second = await prepareCandidate(db, dir('v2'));
console.log('  report:', JSON.stringify(second.report));
const v2 = await gateAndPublish(second.candidateId, 'Eastvale price update');
console.log('  EV answer now:', (await handleQuestion(db, { question: 'What is the membership fee?', region: 'EV' })).answer);

step('7. Unchanged source is a no-op (no candidate, no embedding cost)');
console.log('  ', JSON.stringify(await prepareCandidate(db, dir('v2'))));

step('8. Roll back to the first release without re-embedding');
const { rows: [rb] } = await db.query('SELECT kb_rollback($1, $2, $3, $4) AS id', [v1, v2, 'demo-reviewer', 'Price update withdrawn']);
console.log(`  active release is now ${rb.id} (copy of ${v1.slice(0, 8)})`);
console.log('  EV answer now:', (await handleQuestion(db, { question: 'What is the membership fee?', region: 'EV' })).answer);
