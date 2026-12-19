// Heading-aware chunking.
//
// Fixed-width chunks cut a rule away from its condition and lose the heading that says
// what a paragraph is about. Here a chunk is one heading section (levels two and three):
//
//   - Each chunk carries its breadcrumb (Document / Section / Subsection), and the
//     breadcrumb is part of the embedded text, so the vector knows the context.
//   - A level-three chunk also carries its parent section's introduction, so a
//     subsection never loses what was written above it.
//   - Keys are built from the heading path, not the position, so adding or reordering
//     sections never renames the others. A repeated heading gets ~2; split pieces ~p2.
//   - Sections longer than the limit split at paragraph, then sentence, then word
//     boundaries. Nothing is refused for its length.

const slug = (s) => s.toLowerCase().replace(/^\s*\d+[.)]?\s*/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function split(text, limit) {
  if (text.length <= limit) return [text];
  for (const sep of ['\n\n', '. ', ' ']) {
    const parts = text.split(sep);
    if (parts.length < 2) continue;
    const out = [];
    let cur = '';
    for (const p of parts) {
      const next = cur ? cur + sep + p : p;
      if (next.length > limit && cur) { out.push(cur); cur = p; } else cur = next;
    }
    if (cur) out.push(cur);
    if (out.every((o) => o.length <= limit)) return out;
    return out.flatMap((o) => (o.length > limit ? split(o, limit) : [o]));
  }
  const out = [];
  for (let i = 0; i < text.length; i += limit) out.push(text.slice(i, i + limit));
  return out;
}

/**
 * doc: { id, title, markdown }. Returns chunks:
 * { key, breadcrumb, intro, body, text } where text is what gets embedded.
 */
export function chunkDocument(doc, { limit = 2400 } = {}) {
  const lines = doc.markdown.replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let h2 = null; // the current level-two heading
  let cur = null;
  for (const line of lines) {
    const m = /^(#{2,3})\s+(.*)$/.exec(line);
    if (m) {
      const level = m[1].length;
      if (level === 2) {
        h2 = { heading: m[2].trim() };
        cur = { level, path: [h2.heading], lines: [] };
      } else {
        cur = { level, path: h2 ? [h2.heading, m[2].trim()] : [m[2].trim()], lines: [] };
      }
      sections.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  for (const s of sections) {
    s.body = s.lines.join('\n').trim();
  }
  // A level-two section's own text is the introduction its subsections inherit.
  for (const s of sections) if (s.level === 2) { const h = s.path[0]; for (const t of sections) if (t.level === 3 && t.path[0] === h) t.intro = s.body; }

  const seen = new Map();
  const chunks = [];
  for (const s of sections) {
    if (!s.body) continue;
    let key = `${doc.id}/${s.path.map(slug).join('/')}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > 1) key += `~${n}`;
    const breadcrumb = [doc.title, ...s.path].join(' / ');
    const pieces = split(s.body, limit);
    pieces.forEach((body, i) => {
      const pieceKey = pieces.length > 1 && i > 0 ? `${key}~p${i + 1}` : key;
      const intro = s.intro ?? '';
      chunks.push({ key: pieceKey, breadcrumb, intro, body, text: [breadcrumb, intro, body].filter(Boolean).join('\n\n') });
    });
  }
  return chunks;
}
