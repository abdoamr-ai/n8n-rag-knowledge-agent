[Back to overview](../README.md)

# Retrieval and the agent

```mermaid
flowchart LR
  Q["Question"] --> AG["Agent picks:<br/>category + mode + question"]
  AG --> TOOL["Retrieval tool<br/>(fixed SQL, pinned release)"]
  TOOL --> KW["Keyword search<br/>top 30"]
  TOOL --> VEC["Vector search<br/>top 30"]
  KW & VEC --> RRF["Reciprocal-rank fusion<br/>top 8 passages"]
  RRF --> ANS["Answer citing those passages"]
  TOOL --> TR[("Every call recorded<br/>for evaluation")]
```

## One tool, four modes

The agent has exactly one knowledge tool. It chooses a category and one of four modes:

| Mode | Used for | How |
| --- | --- | --- |
| Search | Most questions | Hybrid keyword + vector search, best 8 passages with source links |
| Lookup | "What does the section on X say?" | The same search, limited to one section heading |
| Full | "Walk me through the whole process" | The category's complete text, in pages of 16,000 characters |
| Coverage | "Which categories do you know?" | Lists the categories in the live release and their status |

Only search and lookup embed the question; full and coverage make no embedding call.

## Hybrid search

- **Keyword search** uses PostgreSQL full-text search, with headings weighted above body
  text. It finds exact terms, names and codes.
- **Vector search** compares embeddings with pgvector. It finds paraphrases.
- Each returns its top 30. **Reciprocal-rank fusion** merges them: a passage earns credit
  for ranking high in either list, so both kinds of match surface. The best 8 are returned.
- Every search is limited to **one category inside the published release**, so an answer
  cannot mix categories or quote unpublished drafts.
- I did not add a reranking model: the corpus was small and already filtered, so another
  model call would add cost and delay with no evidence it helped. The plan was to decide
  this from a labelled benchmark.

## What the model can and cannot do

The model only fills in three things: the category, the mode and the question. The SQL is
fixed, the release is pinned by the workflow, and source links come from the database.
So the model cannot read unpublished drafts, run its own database queries, invent a
source link, or be talked into any of these by text inside a document. Its instructions
also require it to:

- cite the exact section it used;
- ask for the category when the question does not say;
- say plainly when a category is not covered. Each category is marked available,
  unsupported or unavailable, so "we don't cover this" is a deliberate answer, not a
  failed search.

## Models and interfaces

- A primary OpenAI model with a wired fallback model for provider failures, provider-side
  storage off, and prompt caching for the long instructions.
- **Slack**: answers mentions in one channel, verifies request signatures, ignores bot
  messages to avoid loops, answers each event once even if Slack retries, and replies in
  the thread with memory scoped to that thread.
- **Private editor chat** for staff and for testing changes.
- Every retrieval call and every completed answer is saved with its evidence for
  [live evaluation](live-evaluation.md).

In this repository: [db/schema.sql](../db/schema.sql) (kb_retrieve) and
[src/agent.js](../src/agent.js), which implements search; the other modes are described
from production.

## Chunking by headings

[src/chunk.js](../src/chunk.js) cuts a document by its headings instead of by length. Each
chunk is one section, carries its breadcrumb (document, section, subsection) inside the
embedded text, and a subsection also carries its parent section's introduction. Keys come
from the heading path, so inserting or reordering sections renames nothing else. Long
sections split at paragraph, then sentence, then word boundaries.

## Search filtered by case facts

[src/scope.js](../src/scope.js) turns confirmed facts (a country, a path) into a scope.
Exact rules, such as which office serves a country, are looked up as data rather than
searched. Passages tagged for another office or path are filtered out; untagged passages
stay eligible, so general guidance is never hidden.

## Measuring retrieval

[src/retrieval-metrics.js](../src/retrieval-metrics.js) scores a golden question set:
Recall@k (the share of questions whose expected section is in the top k) and MRR (the
average of 1 / rank of the first right section). Questions may accept more than one
section. The release gate reports hit@3, which is Recall@3, and MRR on every candidate.
