// Answer path. In production an LLM agent (n8n AI Agent node) received the question,
// called the retrieval tool, and wrote a cited answer. Here an extractive stand-in
// keeps the demo deterministic and offline. The contract around it is the same:
//   - answers are pinned to one release,
//   - every claim comes from retrieved passages, cited by source link,
//   - a missing region gets a question back, an uncovered region gets a plain refusal,
//   - every completed answer is recorded and queued for live evaluation.
import { retrieve, coveredRegions } from './retrieve.js';
import { activeRelease } from './db.js';

async function regionNames(db, region, candidate) {
  const { rows } = await db.query(
    `SELECT r.title FROM kb_revisions r
     WHERE r.id = (coalesce(
       (SELECT manifest FROM kb_candidates WHERE id = $2),
       (SELECT x.manifest FROM kb_releases x JOIN kb_active a ON a.release_id = x.id)) ->> $1)::uuid`,
    [region, candidate]
  );
  const first = rows[0]?.title?.split(' ')[0];
  return [region, first].filter(Boolean).map((s) => s.replace(/[^A-Za-z0-9]/g, ''));
}

export async function answer(db, { question, region, candidate = null }) {
  if (!region) {
    return { kind: 'clarify', answer: 'Which region is this about?', citations: [], evidence: [] };
  }
  const covered = await coveredRegions(db, { candidate });
  if (!covered.includes(region)) {
    return { kind: 'refusal', answer: `There is no published guidance for region ${region}.`, citations: [], evidence: [] };
  }
  // The region is already a hard filter, so its name adds no signal to the search and
  // can pull generic sections (like an overview that repeats the name) above the
  // relevant one. The answer gate caught exactly this; strip it from the query.
  const names = await regionNames(db, region, candidate);
  const query = question.replace(new RegExp(`\\b(${names.join('|')})\\b`, 'gi'), ' ').trim() || question;
  const evidence = await retrieve(db, { region, question: query, limit: 3, candidate });
  if (evidence.length === 0) {
    return { kind: 'refusal', answer: 'The published guidance does not cover this question.', citations: [], evidence };
  }
  // Like the LLM, read more than one passage: the best two, each cited.
  const used = evidence.slice(0, 2);
  return {
    kind: 'answer',
    answer: used.map((p) => `${p.body.split('\n').join(' ')} [${p.heading}]`).join(' '),
    citations: used.map((p) => p.source_url),
    evidence,
  };
}

// Interface wrapper used by Slack and the editor chat: answer, then record provenance
// and queue exactly one evaluation run for the completed answer.
export async function handleQuestion(db, { question, region, iface = 'editor-chat', isTest = false }) {
  const release = await activeRelease(db);
  const result = await answer(db, { question, region });
  if (result.kind === 'clarify') return result; // no completed answer, nothing to evaluate
  const evidence = result.evidence.map(({ ordinal, heading, source_url, revision_id, score }) => ({
    ordinal, heading, source_url, revision_id, score,
  }));
  const turn = await db.query(
    `INSERT INTO agent_turns (interface, question, region, answer, citations, release_id, evidence)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [isTest ? 'synthetic' : iface, question, region, result.answer,
      JSON.stringify(result.citations), release, JSON.stringify(evidence)]
  );
  await db.query('INSERT INTO eval_runs (turn_id, is_test) VALUES ($1, $2)', [turn.rows[0].id, isTest]);
  return { ...result, turnId: turn.rows[0].id };
}
