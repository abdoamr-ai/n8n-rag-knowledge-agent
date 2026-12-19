import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkDocument } from '../src/chunk.js';
import { scopeFromFacts, applyScope } from '../src/scope.js';
import { retrievalMetrics } from '../src/retrieval-metrics.js';

const doc = {
  id: 'guide',
  title: 'Member guide',
  markdown: [
    '## 1. Fees',
    'Fees are paid yearly.',
    '### Late payment',
    'A late payment adds a penalty.',
    '## Guests',
    'Guests sign in at the desk.',
    '## Guests',
    'Guests leave by ten.',
  ].join('\n'),
};

test('chunks carry their breadcrumb and the parent introduction', () => {
  const chunks = chunkDocument(doc);
  const late = chunks.find((c) => c.key === 'guide/fees/late-payment');
  assert.equal(late.breadcrumb, 'Member guide / 1. Fees / Late payment');
  assert.equal(late.intro, 'Fees are paid yearly.');
  assert.match(late.text, /^Member guide \/ 1\. Fees \/ Late payment\n\nFees are paid yearly\.\n\nA late payment/);
});

test('keys come from headings, so inserting a section renames nothing else', () => {
  const before = chunkDocument(doc).map((c) => c.key);
  const after = chunkDocument({ ...doc, markdown: '## Opening hours\nOpen daily.\n' + doc.markdown }).map((c) => c.key);
  for (const k of before) assert.ok(after.includes(k));
  assert.ok(before.includes('guide/guests~2'));
});

test('long sections split at boundaries and nothing is refused', () => {
  const body = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} explains one rule in detail`).join('. ');
  const chunks = chunkDocument({ id: 'd', title: 'T', markdown: '## Long\n' + body }, { limit: 300 });
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.body.length <= 300));
  assert.equal(chunks[1].key, 'd/long~p2');
});

test('facts select the office from exact rules, and untagged guidance stays', () => {
  const rules = { countries: { NL: { office: 'north' }, EV: { office: 'east' } } };
  const scope = scopeFromFacts(rules, { country: 'nl', path: 'renewal' });
  assert.equal(scope.office, 'north');
  const passages = [
    { key: 'a', tags: { office: 'north' } },
    { key: 'b', tags: { office: 'east' } },
    { key: 'c', tags: {} },
    { key: 'd', tags: { office: 'north', path: 'first-visit' } },
  ];
  assert.deepEqual(applyScope(passages, scope).map((p) => p.key), ['a', 'c']);
  assert.equal(scopeFromFacts(rules, { country: 'XX' }).warnings.length, 1);
});

test('Recall@k and MRR over a golden set', () => {
  const m = retrievalMetrics(
    [
      { expected: ['fees'], got: ['fees', 'guests'] },
      { expected: ['guests'], got: ['fees', 'guests'] },
      { expected: ['hours', 'opening'], got: ['fees', 'guests', 'x', 'y', 'z', 'w', 'opening'] },
      { expected: ['parking'], got: ['fees'] },
    ],
    6,
  );
  assert.equal(m.recall_at_k, 0.5);
  assert.equal(m.mrr, +((1 + 0.5 + 1 / 7) / 4).toFixed(3));
  assert.equal(m.misses.length, 2);
});
