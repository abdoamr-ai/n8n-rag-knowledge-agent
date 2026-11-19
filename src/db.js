// Opens an in-memory PostgreSQL (PGlite) with pgvector and loads the schema.
// Production used a hosted PostgreSQL; the SQL is the same.
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';

const schemaUrl = new URL('../db/schema.sql', import.meta.url);

export async function openDb() {
  const db = new PGlite({ extensions: { vector } });
  await db.exec(await readFile(schemaUrl, 'utf8'));
  return db;
}

export async function activeRelease(db) {
  const { rows } = await db.query('SELECT release_id FROM kb_active WHERE singleton');
  return rows[0]?.release_id ?? null;
}

export async function activeManifest(db) {
  const { rows } = await db.query(
    'SELECT r.manifest FROM kb_active a JOIN kb_releases r ON r.id = a.release_id'
  );
  return rows[0]?.manifest ?? {};
}
