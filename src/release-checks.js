// Release gates. A candidate can only be published after all three pass for that
// exact candidate. The database enforces this again inside kb_publish.
import { retrieve } from './retrieve.js';
import { answer } from './agent.js';
import { DIMENSIONS } from './embed.js';

async function record(db, candidateId, kind, passed, summary) {
  await db.query(
    'INSERT INTO kb_evaluations (candidate_id, kind, passed, summary) VALUES ($1, $2, $3, $4)',
    [candidateId, kind, passed, JSON.stringify(summary)]
  );
  return { kind, passed, ...summary };
}

// 1. Integrity: checks the stored data, not a model's opinion of it.
export async function checkIntegrity(db, candidateId) {
  const { rows } = await db.query(
    `SELECT m.key AS region, r.id, r.region AS stored_region, length(r.body) AS chars,
            jsonb_array_length(r.warnings) AS warnings,
            count(c.ordinal) AS chunks,
            count(c.ordinal) FILTER (WHERE vector_dims(c.embedding) <> $2) AS wrong_dims,
            count(c.ordinal) FILTER (WHERE vector_norm(c.embedding) = 0) AS zero_vectors
     FROM kb_candidates k
     CROSS JOIN LATERAL jsonb_each_text(k.manifest) m
     LEFT JOIN kb_revisions r ON r.id = m.value::uuid
     LEFT JOIN kb_chunks c ON c.revision_id = r.id
     WHERE k.id = $1
     GROUP BY m.key, r.id, r.region, r.body, r.warnings`,
    [candidateId, DIMENSIONS]
  );
  const problems = [];
  for (const r of rows) {
    if (!r.id) { problems.push(`${r.region}: revision missing`); continue; }
    if (r.stored_region !== r.region) problems.push(`${r.region}: mapped to a revision of ${r.stored_region}`);
    if (Number(r.chars) === 0) problems.push(`${r.region}: empty text`);
    if (Number(r.chunks) === 0) problems.push(`${r.region}: no passages`);
    if (Number(r.wrong_dims) > 0) problems.push(`${r.region}: wrong vector dimensions`);
    if (Number(r.zero_vectors) > 0) problems.push(`${r.region}: zero vectors`);
    if (Number(r.warnings) > 0) problems.push(`${r.region}: extraction warnings`);
  }
  return record(db, candidateId, 'integrity', problems.length === 0, { regions: rows.length, problems });
}

// 2. Retrieval: labelled question -> expected section. Measures hit@3 and mean
//    reciprocal rank, and asserts isolation: no passage from another region or
//    revision may ever come back.
export async function checkRetrieval(db, candidateId, cases, { minHitAt3 = 0.85 } = {}) {
  const { rows: [{ manifest }] } = await db.query('SELECT manifest FROM kb_candidates WHERE id = $1', [candidateId]);
  let hits = 0;
  let rr = 0;
  const misses = [];
  const leaks = [];
  for (const c of cases) {
    const got = await retrieve(db, { region: c.region, question: c.question, limit: 3, candidate: candidateId });
    if (got.some((p) => p.revision_id !== manifest[c.region])) leaks.push(c.question);
    const rank = got.findIndex((p) => p.heading === c.expect_heading);
    if (rank >= 0) { hits++; rr += 1 / (rank + 1); }
    else misses.push({ question: c.question, expected: c.expect_heading, got: got.map((p) => p.heading) });
  }
  const hitAt3 = hits / cases.length;
  const summary = {
    cases: cases.length,
    hit_at_3: +hitAt3.toFixed(3), // Recall@3: one expected section per question
    mrr: +(rr / cases.length).toFixed(3),
    misses,
    leaks,
  };
  return record(db, candidateId, 'retrieval', hitAt3 >= minHitAt3 && leaks.length === 0, summary);
}

// 3. Answers: end-to-end answers against the candidate, checked deterministically.
export async function checkAnswers(db, candidateId, cases) {
  const failures = [];
  for (const c of cases) {
    const a = await answer(db, { question: c.question, region: c.region, candidate: candidateId });
    if (c.expect_refusal) {
      if (a.kind !== 'refusal') failures.push({ question: c.question, reason: 'expected a refusal' });
      continue;
    }
    for (const needle of c.must_include ?? []) {
      if (!a.answer.includes(needle)) failures.push({ question: c.question, reason: `missing "${needle}"` });
    }
    if (c.must_cite && !a.citations.some((u) => u.includes(c.must_cite))) {
      failures.push({ question: c.question, reason: 'wrong or missing citation' });
    }
    const evidenceUrls = new Set(a.evidence.map((p) => p.source_url));
    if (a.citations.some((u) => !evidenceUrls.has(u))) {
      failures.push({ question: c.question, reason: 'cited a source it did not retrieve' });
    }
  }
  return record(db, candidateId, 'answers', failures.length === 0, { cases: cases.length, failures });
}
