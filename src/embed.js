// Deterministic local embedding so the demo runs offline with no API key.
// It hashes word stems into a fixed-size vector (a "hashing trick" bag of words).
// Production used a hosted embedding model (1536 dimensions); swap embed() for that call.
export const DIMENSIONS = 256;

const STOP = new Set(
  'a an the and or of to in on for is are be by with what when how do does i my it its this that which must can'.split(' ')
);

export function tokens(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w))
    .map((w) => w.replace(/(ing|ed|es|s)$/, ''));
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function embed(text) {
  const v = new Array(DIMENSIONS).fill(0);
  for (const t of tokens(text)) v[fnv1a(t) % DIMENSIONS] += 1;
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

export const toSql = (v) => `[${v.map((x) => x.toFixed(6)).join(',')}]`;
