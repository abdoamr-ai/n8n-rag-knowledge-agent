// The agent's only knowledge tool. Fixed, parameterized SQL: the model chooses the
// region and the question text, never the query, the release or the database.
import { embed, toSql } from './embed.js';

export async function retrieve(db, { region, question, limit = 8, release = null, candidate = null }) {
  const { rows } = await db.query(
    'SELECT * FROM kb_retrieve($1, $2, $3::vector, $4, $5, $6)',
    [region, question, toSql(embed(question)), limit, release, candidate]
  );
  return rows;
}

export async function coveredRegions(db, { release = null, candidate = null } = {}) {
  const { rows } = candidate
    ? await db.query('SELECT manifest FROM kb_candidates WHERE id = $1', [candidate])
    : await db.query(
        'SELECT manifest FROM kb_releases WHERE id = coalesce($1, (SELECT release_id FROM kb_active))',
        [release]
      );
  return Object.keys(rows[0]?.manifest ?? {});
}
