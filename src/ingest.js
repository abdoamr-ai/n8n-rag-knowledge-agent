// Knowledge update path: parse source documents, detect which regions changed,
// embed only those, and stage a candidate manifest. Nothing goes live here.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { embed, toSql } from './embed.js';
import { activeManifest, activeRelease } from './db.js';

export function parseDocument(raw) {
  const warnings = [];
  const meta = {};
  const front = raw.match(/^---\n([\s\S]*?)\n---\n/);
  if (front) {
    for (const line of front[1].split('\n')) {
      const [k, ...rest] = line.split(':');
      meta[k.trim()] = rest.join(':').trim();
    }
  }
  const body = front ? raw.slice(front[0].length) : raw;
  const sections = [];
  for (const block of body.split(/^## /m).slice(1)) {
    const [heading, ...lines] = block.split('\n');
    const text = lines.join('\n').trim();
    if (!text) warnings.push(`empty section: ${heading.trim()}`);
    sections.push({ heading: heading.trim(), body: text });
  }
  if (!meta.region) warnings.push('missing region');
  if (sections.length === 0) warnings.push('no sections found');
  return { region: meta.region, title: meta.title, source_url: meta.source_url, sections, warnings };
}

// Canonical fingerprint: whitespace-insensitive, so cosmetic edits do not trigger re-embedding.
export const fingerprint = (doc) =>
  createHash('sha256')
    .update(doc.sections.map((s) => `${s.heading}\n${s.body.replace(/\s+/g, ' ')}`).join('\n'))
    .digest('hex');

const anchor = (heading) => heading.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export async function prepareCandidate(db, dirOrUrl) {
  const dir = dirOrUrl instanceof URL ? fileURLToPath(dirOrUrl) : dirOrUrl;
  const base = await activeRelease(db);
  const manifest = { ...(await activeManifest(db)) };
  const report = { changed: [], unchanged: [], embedded_passages: 0, warnings: {} };

  const files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort();
  for (const file of files) {
    const raw = (await readFile(join(dir, file), 'utf8')).replace(/\r\n/g, '\n');
    const doc = parseDocument(raw);
    const fp = fingerprint(doc);
    if (doc.warnings.length) report.warnings[doc.region ?? file] = doc.warnings;

    const existing = await db.query(
      'SELECT id FROM kb_revisions WHERE region = $1 AND fingerprint = $2',
      [doc.region, fp]
    );
    if (existing.rows[0] && manifest[doc.region] === existing.rows[0].id) {
      report.unchanged.push(doc.region);
      continue;
    }

    let revisionId = existing.rows[0]?.id;
    if (!revisionId) {
      const body = doc.sections.map((s) => `## ${s.heading}\n${s.body}`).join('\n\n');
      const ins = await db.query(
        `INSERT INTO kb_revisions (region, title, source_url, body, fingerprint, warnings)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [doc.region, doc.title, doc.source_url, body, fp, JSON.stringify(doc.warnings)]
      );
      revisionId = ins.rows[0].id;
      for (const [i, s] of doc.sections.entries()) {
        await db.query(
          `INSERT INTO kb_chunks (revision_id, ordinal, heading, body, source_url, embedding)
           VALUES ($1, $2, $3, $4, $5, $6::vector)`,
          [revisionId, i, s.heading, s.body, `${doc.source_url}#${anchor(s.heading)}`, toSql(embed(`${s.heading} ${s.body}`))]
        );
        report.embedded_passages++;
      }
    }
    manifest[doc.region] = revisionId;
    report.changed.push(doc.region);
  }

  // An unchanged source is recorded as a no-op: no candidate, no embedding cost.
  if (report.changed.length === 0) return { noop: true, report };

  const { rows } = await db.query(
    'INSERT INTO kb_candidates (manifest, base_release_id, report) VALUES ($1, $2, $3) RETURNING id',
    [JSON.stringify(manifest), base, JSON.stringify(report)]
  );
  return { candidateId: rows[0].id, baseRelease: base, report };
}
