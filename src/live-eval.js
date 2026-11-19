// Live evaluation of real answers after deployment, separate from the release gates.
// A scheduled n8n workflow claimed one pending answer every few minutes.
// Deterministic checks run first; an LLM judge (optional here) scores relevance,
// support and completeness 0-4 from the captured evidence only. A critical code
// finding can never be overruled by a high judge score.

export async function deterministicFindings(db, turn) {
  const findings = [];
  const { rows: [rel] } = await db.query('SELECT manifest FROM kb_releases WHERE id = $1', [turn.release_id]);
  const expected = rel?.manifest?.[turn.region] ?? null;
  const refusal = turn.citations.length === 0;

  if (!rel) findings.push({ level: 'critical', code: 'unknown_release' });
  for (const p of turn.evidence) {
    if (p.revision_id !== expected) {
      findings.push({ level: 'critical', code: 'cross_region_or_stale_evidence', heading: p.heading });
    }
  }
  const urls = new Set(turn.evidence.map((p) => p.source_url));
  for (const c of turn.citations) {
    if (!urls.has(c)) findings.push({ level: 'critical', code: 'citation_not_in_evidence', citation: c });
  }
  if (!refusal && turn.evidence.length === 0) findings.push({ level: 'review', code: 'answer_without_evidence' });
  if (refusal && expected) findings.push({ level: 'review', code: 'refused_but_region_is_covered' });
  return findings;
}

export async function evaluateNext(db, { now = new Date(), judge = null } = {}) {
  const { rows: [run] } = await db.query('SELECT * FROM eval_claim($1)', [now]);
  if (!run) return null; // empty queue: no model call, no cost
  const { rows: [turn] } = await db.query('SELECT * FROM agent_turns WHERE id = $1', [run.turn_id]);

  const findings = await deterministicFindings(db, turn);
  let scores = null;
  if (judge) {
    scores = await judge({ question: turn.question, answer: turn.answer, evidence: turn.evidence });
    for (const [k, v] of Object.entries(scores)) {
      if (v !== null && v < 3) findings.push({ level: 'review', code: `judge_low_${k}`, score: v });
    }
  }
  const outcome = findings.some((f) => f.level === 'critical') ? 'critical' : findings.length ? 'review' : 'healthy';
  const { rows: [{ ok }] } = await db.query(
    'SELECT eval_save($1, $2, $3, $4, $5) AS ok',
    [run.id, run.lease_token, outcome, JSON.stringify({ findings, scores }), now]
  );
  return { runId: run.id, outcome, findings, scores, saved: ok };
}

export async function recordReview(db, { runId, reviewer, disposition, note }) {
  await db.query(
    'INSERT INTO eval_reviews (run_id, reviewer, disposition, note) VALUES ($1, $2, $3, $4)',
    [runId, reviewer, disposition, note]
  );
}

export async function performanceReport(db) {
  const { rows } = await db.query(
    `SELECT
       count(*) FILTER (WHERE status = 'done' AND NOT is_test)      AS evaluated,
       count(*) FILTER (WHERE outcome = 'healthy' AND NOT is_test)  AS healthy,
       count(*) FILTER (WHERE outcome = 'review' AND NOT is_test)   AS review,
       count(*) FILTER (WHERE outcome = 'critical' AND NOT is_test) AS critical,
       count(*) FILTER (WHERE status = 'error')                     AS evaluator_errors,
       count(*) FILTER (WHERE status IN ('pending','processing'))   AS backlog,
       count(*) FILTER (WHERE outcome IN ('review','critical') AND NOT is_test AND NOT EXISTS (
         SELECT 1 FROM eval_reviews v
         WHERE v.run_id = eval_runs.id AND v.disposition IN ('resolved','false_positive'))) AS unresolved
     FROM eval_runs`
  );
  return Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, Number(v)]));
}
