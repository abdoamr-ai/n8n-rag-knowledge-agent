[Back to overview](../README.md)

# Live evaluation of real answers

Release gates test a candidate before launch. This separate system scores what actually
happens afterwards, on every completed answer. [src/live-eval.js](../src/live-eval.js)

```mermaid
sequenceDiagram
  participant Agent
  participant DB as Postgres
  participant Eval as Evaluator (every few minutes)
  participant App as Operations app
  participant Human as Reviewer
  Agent->>DB: save turn + retrieved evidence, queue one run
  Eval->>DB: claim one run (row lock, SKIP LOCKED, 15-minute lease)
  Eval->>Eval: code checks (category, release, citations)
  Eval->>Eval: LLM judge: relevance, support, completeness 0-4
  Eval->>DB: save only while it still owns the lease
  Eval-->>App: change notification
  App->>Human: reports, case list, case details
  Human->>DB: append a decision
```

## How an answer is scored

1. **Capture.** Each completed answer gets one evaluation run; a unique turn ID prevents
   duplicates. Synthetic test questions are marked and kept out of live numbers.
2. **Claim.** A scheduled evaluator claims one pending run with a lease. A crashed run is
   reclaimed when the lease expires; three attempts, then a visible error.
3. **Code checks first.** Evidence from the wrong category or an old version, or a
   citation the agent never retrieved, is **critical**. Empty evidence, slow retrieval or
   incomplete full-text pages ask for review.
4. **LLM judge second.** It sees only the captured evidence, has no tools, returns strict
   JSON, and stores its rubric version and token usage beside its scores. A high score can
   never overrule a critical code finding.
5. **Outcome.** healthy, review, critical, or evaluator error, saved only by the lease owner.

## Reports and human review

- A performance report shows recent outcomes, backlog age, retrieval timing and the
  unresolved cases.
- A case view shows the question, answer, pinned release, evidence, code findings, model
  findings and the review history.
- Reviewers append a decision: confirmed issue, false positive, resolved, or needs source
  review. Decisions never edit knowledge; confirmed failures become new test cases.
- An hourly storage health check looks for invalid vectors, empty categories and expired
  leases.
- In production these reports were shown inside the operations app; a notification
  workflow told the app when to refresh, while full case bodies stayed in n8n.
