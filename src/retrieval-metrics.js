// Retrieval metrics for a golden question set.
//
// Recall@k: the share of questions whose expected section is in the top k results.
// MRR (mean reciprocal rank): the average of 1 / rank of the first expected result, so a
// right answer at rank 1 counts 1, at rank 2 counts 0.5, and a miss counts 0.
// A question may accept more than one section.

/** results: [{ expected: string[], got: string[] }] in rank order. */
export function retrievalMetrics(results, k = 6) {
  if (!results.length) return { cases: 0, k, recall_at_k: 0, mrr: 0, misses: [] };
  let found = 0;
  let rr = 0;
  const misses = [];
  for (const r of results) {
    const rank = r.got.findIndex((g) => r.expected.includes(g));
    if (rank >= 0 && rank < k) found++;
    if (rank >= 0) rr += 1 / (rank + 1);
    if (rank < 0 || rank >= k) misses.push({ expected: r.expected, got: r.got.slice(0, k) });
  }
  return {
    cases: results.length,
    k,
    recall_at_k: +(found / results.length).toFixed(3),
    mrr: +(rr / results.length).toFixed(3),
    misses,
  };
}
