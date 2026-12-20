# RAG knowledge agent with release gates and live evaluation

## The problem

Customer-facing AI agents, and the staff working alongside them, needed fast, correct
answers from a large set of procedures that changed often and differed by category (for
example by location or topic). A wrong answer meant a wrong action on a customer's case,
so the knowledge base had to answer only from published, reviewed text, never mix
categories, cite its source, and be measurably checked. In production, the customer-facing
agents look answers up in it while handling real customer cases.

I built the production system on n8n, PostgreSQL with pgvector and OpenAI models, fed by
a knowledge editor in the operations app I built. This repository is a **rebuilt,
runnable version on invented sample data**; the production system is private.

## What I built

```mermaid
flowchart TB
  ED["1. Knowledge editor<br/>(operations app)"] -->|signed submission| PR["2. Prepare:<br/>extract, chunk, embed changes"]
  PR --> GT["3. Release gates:<br/>integrity, retrieval, answers"]
  GT --> REL[("4. Published release")]
  Q["5. Question from Slack or chat"] --> AG[Agent]
  AG -->|"hybrid search,<br/>one category, one release"| REL
  AG --> ANS["Cited answer + evidence saved"]
  ANS --> EV["6. Live evaluation:<br/>code checks, then LLM judge"]
  EV -->|"7. reports and reviews"| ED
```

1. Staff write procedures in the editor; each section has a stable ID and a category.
   [Knowledge source](docs/knowledge-source.md)
2. n8n fetches the exact submitted version, then extracts, chunks and embeds only what
   changed. [Preparing documents](docs/preparing-documents.md)
3. Three checks must pass before anything goes live. [Release gates](docs/release-gates.md)
4. One switch makes the whole new version live at once; rollback is one step.
   [Release gates](docs/release-gates.md)
5. The agent searches only the published text of one category, combining keyword and
   vector search, and must cite what it found. [Retrieval](docs/retrieval.md)
6. Every answer is scored automatically. [Live evaluation](docs/live-evaluation.md)
7. Reports and flagged answers go back to the editor for people to review.

## Hard problems I solved

| Problem | What I did |
| --- | --- |
| A half-finished edit could go live and be quoted as fact. | Knowledge changes only through releases that must pass three checks, enforced by the database, and go live in one atomic switch. |
| Answers could mix rules from different categories. | Every search is locked to one category inside one published version; a test proves no other category's text can come back. |
| The model could be steered by text inside a document, or invent sources. | The model only chooses the category and the question. The SQL, the published version and the source links are fixed by the system. |
| Exact terms (names, codes) and paraphrased questions need different search methods. | Keyword and vector search run side by side and are merged with reciprocal-rank fusion. |
| Fixed-size chunks split a rule from its condition and lost the heading context. | Chunks follow headings, carry their section path and parent introduction, and keep stable keys; search is filtered by facts from the case, with exact rules looked up as data. |
| Retrieval quality was a feeling, not a number. | A golden question set reports Recall@k and MRR on every release candidate. |
| Re-embedding everything on every edit was slow and costly. | Change detection embeds only text that actually changed; unchanged updates cost nothing. |
| Nobody knew whether answers stayed correct after launch. | Every answer is saved with its evidence and scored: code checks first, then an LLM judge, then human review. |

## Stack

n8n · OpenAI (chat model with fallback, text-embedding-3-small) · PostgreSQL + pgvector ·
PostgreSQL full-text search · Next.js editor · Slack · Railway

## Run it

```bash
npm install
npm test        # 17 tests
npm run demo    # submit, gate, publish, answer, evaluate, update, roll back
```

The tests run the real SQL on an in-memory PostgreSQL with pgvector, and prove the
release gates, category isolation, rollback, the evaluator's locking rules and the judge
rules. Embeddings and answers use offline stand-ins. [Details](docs/running-locally.md)

**Deep dives:** [Knowledge source](docs/knowledge-source.md) ·
[Preparing documents](docs/preparing-documents.md) · [Release gates](docs/release-gates.md) ·
[Retrieval](docs/retrieval.md) · [Live evaluation](docs/live-evaluation.md) ·
[Running locally](docs/running-locally.md)
