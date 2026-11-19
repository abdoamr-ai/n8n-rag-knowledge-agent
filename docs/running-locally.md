[Back to overview](../README.md)

# Running it locally

Node.js 20 or newer. No database server or API key: an in-memory PostgreSQL with
pgvector ([PGlite](https://pglite.dev)) starts inside the process.

```bash
npm install
npm test        # 12 tests: gates, isolation, rollback, leases, judge rules
npm run demo    # full walkthrough with printed output
```

The demo prepares a release, shows publication refused before the gates run, publishes,
answers Slack-style questions, evaluates them, updates one category, and rolls back.

## What the offline stand-ins change

- The sample categories are three fictional cities, so the code calls a category a
  "region".

- [src/embed.js](../src/embed.js) is a hashing bag-of-words embedding with no sense of
  synonyms. In the demo, "How much does it cost to join?" misses the Fees section; the
  retrieval gate reports it and its threshold still passes. A real embedding model closes
  the gap: swap embed() for the provider call.
- [src/agent.js](../src/agent.js) builds answers from the top passages instead of calling an
  LLM, so results are deterministic. The contract around it (pinning, citations,
  refusals, tracing) is the production one.

## Repository map

| Path | What it is |
| --- | --- |
| [db/schema.sql](../db/schema.sql) | Tables, publish and rollback, hybrid retrieval, evaluation queue |
| [src/ingest.js](../src/ingest.js) | Parse, fingerprint, embed changed categories, stage a candidate |
| [src/release-checks.js](../src/release-checks.js) | Integrity, retrieval and answer gates |
| [src/agent.js](../src/agent.js) | Answer path and provenance recording |
| [src/live-eval.js](../src/live-eval.js) | Leased evaluator, findings, reports, reviews |
| [sample-data/](../sample-data/) | Invented policies for three fictional cities |
| [eval/](../eval/) | Labelled retrieval and answer cases |

## What I would do next

- An owner-labelled benchmark to measure recall and decide on reranking with data.
- Calibrate the judge against human reviews before setting alert thresholds.
- Least-privilege database roles per workflow, retention rules, and load tests.
